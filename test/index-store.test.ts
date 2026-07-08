import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { INDEX_FILENAME, type IndexEntry } from '../src/archive.js';
import {
  appendIndexEntry,
  GENESIS_PREV_HASH,
  INDEX_LOCK_FILENAME,
  findByPieceCid,
  listEntries,
  readIndex,
  verifyChain,
  type Schema2IndexEntry,
  type Schema2IndexEntryDraft,
  type Schema1IndexEntry,
} from '../src/index-store.js';

let base: string;
let counter = 0;

function freshDataDir(): string {
  counter += 1;
  return path.join(base, `data-${counter}`);
}

function entry(overrides: Partial<Schema1IndexEntry> = {}): Schema1IndexEntry {
  const n = counter + Math.floor(Math.random() * 1000);
  return {
    schema: 1,
    sessionId: `session-${n}`,
    sourcePath: `/tmp/session-${n}.jsonl`,
    pieceCid: `bafkziindex${n}`,
    plaintextSha256: `${n}`.padStart(64, '0'),
    sizes: { raw: 100 + n, gzip: 50 + n, encrypted: 78 + n },
    network: 'calibration',
    uploadComplete: true,
    copies: 2,
    timestamp: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`,
    ...overrides,
  };
}

function schema2Draft(overrides: Partial<Schema2IndexEntryDraft> = {}): Schema2IndexEntryDraft {
  const baseEntry = entry();
  return {
    ...baseEntry,
    schema: 2,
    redactedSha256: baseEntry.plaintextSha256,
    redactions: [],
    ...overrides,
  };
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function writeIndex(dataDir: string, lines: string[]): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, INDEX_FILENAME), `${lines.join('\n')}\n`);
}

beforeEach(async () => {
  if (base === undefined) {
    base = await mkdtemp(path.join(os.tmpdir(), 'filight-index-test-'));
  }
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('readIndex', () => {
  it('returns an empty list when the archive index is missing', async () => {
    await expect(readIndex({ dataDir: freshDataDir() })).resolves.toEqual([]);
  });

  it('parses schema-1 JSONL entries', async () => {
    const dataDir = freshDataDir();
    const one = entry({ sessionId: 'one' });
    const two = entry({ sessionId: 'two' });
    await writeIndex(dataDir, [JSON.stringify(one), JSON.stringify(two)]);
    expect(await readIndex({ dataDir })).toEqual([one, two]);
  });

  it('parses schema-2 JSONL entries', async () => {
    const dataDir = freshDataDir();
    const one: Schema2IndexEntry = {
      ...schema2Draft({ sessionId: 'schema-2' }),
      prevHash: GENESIS_PREV_HASH,
      redactions: [{ rule: 'env-assignment', count: 2 }],
    };
    await writeIndex(dataDir, [JSON.stringify(one)]);

    expect(await readIndex({ dataDir })).toEqual([one]);
  });

  it('skips corrupt lines with a warning', async () => {
    const dataDir = freshDataDir();
    const good = entry({ sessionId: 'good' });
    const onWarn = vi.fn();
    await writeIndex(dataDir, [JSON.stringify(good), '{bad json', JSON.stringify({ schema: 1 })]);

    expect(await readIndex({ dataDir, onWarn })).toEqual([good]);
    expect(onWarn).toHaveBeenCalledTimes(2);
    expect(onWarn.mock.calls[0]![0]).toMatch(/line 2/);
    expect(onWarn.mock.calls[1]![0]).toMatch(/line 3/);
  });
});

describe('appendIndexEntry', () => {
  it('uses the genesis prevHash for the first schema-2 append', async () => {
    const dataDir = freshDataDir();
    const appended = await appendIndexEntry(dataDir, schema2Draft({ sessionId: 'first' }));

    expect(appended.prevHash).toBe(GENESIS_PREV_HASH);
    const lines = (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0]!)).toEqual(appended);
  });

  it('hashes all existing prefix bytes before appending', async () => {
    const dataDir = freshDataDir();
    const legacy = entry({ sessionId: 'legacy' });
    await writeIndex(dataDir, [JSON.stringify(legacy)]);
    const before = await readFile(path.join(dataDir, INDEX_FILENAME));

    const appended = await appendIndexEntry(dataDir, schema2Draft({ sessionId: 'after-legacy' }));

    expect(appended.prevHash).toBe(sha256(before));
  });

  it('steals a stale lockfile with a warning', async () => {
    const dataDir = freshDataDir();
    await mkdir(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, INDEX_LOCK_FILENAME);
    await writeFile(lockPath, 'stale');
    await utimes(lockPath, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'));
    const onWarn = vi.fn();

    await appendIndexEntry(dataDir, schema2Draft(), { onWarn, lockStaleMs: 1 });

    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining('stealing stale archive index lock'));
    await expect(readFile(lockPath)).rejects.toThrow();
  });

  it('serializes concurrent appends through the lockfile', async () => {
    const dataDir = freshDataDir();
    const [first, second] = await Promise.all([
      appendIndexEntry(dataDir, schema2Draft({ sessionId: 'concurrent-1' }), { lockRetryMs: 1 }),
      appendIndexEntry(dataDir, schema2Draft({ sessionId: 'concurrent-2' }), { lockRetryMs: 1 }),
    ]);
    const file = await readFile(path.join(dataDir, INDEX_FILENAME));
    const lines = file.toString('utf8').trim().split('\n');
    const parsed = lines.map((line) => JSON.parse(line) as Schema2IndexEntry);

    expect(lines).toHaveLength(2);
    expect(parsed.map((e) => e.prevHash)).toEqual([GENESIS_PREV_HASH, sha256(`${lines[0]}\n`)]);
    expect(new Set([first.sessionId, second.sessionId])).toEqual(
      new Set(['concurrent-1', 'concurrent-2']),
    );
    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: true,
      entries: 2,
      legacyEntries: 0,
    });
  });
});

describe('verifyChain', () => {
  async function writeMixedChain(dataDir: string): Promise<string[]> {
    const legacy = entry({ sessionId: 'legacy' });
    await writeIndex(dataDir, [JSON.stringify(legacy)]);
    await appendIndexEntry(dataDir, schema2Draft({ sessionId: 'schema-2-a' }));
    await appendIndexEntry(dataDir, schema2Draft({ sessionId: 'schema-2-b' }));
    return (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8')).trimEnd().split('\n');
  }

  it('returns a valid empty result for a missing index', async () => {
    await expect(verifyChain({ path: path.join(freshDataDir(), INDEX_FILENAME) })).resolves.toEqual({
      valid: true,
      entries: 0,
      legacyEntries: 0,
      headHash: GENESIS_PREV_HASH,
    });
  });

  it('rejects relative tamper-drill paths', async () => {
    await expect(verifyChain({ path: 'relative.jsonl' })).rejects.toThrow(/absolute/);
  });

  it('verifies a schema-1 legacy prefix followed by schema-2 entries', async () => {
    const dataDir = freshDataDir();
    await writeMixedChain(dataDir);
    const file = await readFile(path.join(dataDir, INDEX_FILENAME));

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toEqual({
      valid: true,
      entries: 3,
      legacyEntries: 1,
      headHash: sha256(file),
    });
  });

  it('detects a modified legacy byte at the first later schema-2 line', async () => {
    const dataDir = freshDataDir();
    const lines = await writeMixedChain(dataDir);
    const tampered = lines.map((line, i) => (i === 0 ? line.replace('legacy', 'legacz') : line));
    await writeFile(path.join(dataDir, INDEX_FILENAME), `${tampered.join('\n')}\n`);

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 2,
      entries: 3,
      legacyEntries: 1,
    });
  });

  it('detects a modified schema-2 line at the next schema-2 line', async () => {
    const dataDir = freshDataDir();
    const lines = await writeMixedChain(dataDir);
    const tampered = lines.map((line, i) =>
      i === 1 ? line.replace('schema-2-a', 'schema-2-x') : line,
    );
    await writeFile(path.join(dataDir, INDEX_FILENAME), `${tampered.join('\n')}\n`);

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 3,
    });
  });

  it('detects a deleted middle line', async () => {
    const dataDir = freshDataDir();
    const lines = await writeMixedChain(dataDir);
    await writeFile(path.join(dataDir, INDEX_FILENAME), `${[lines[0], lines[2]].join('\n')}\n`);

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 2,
    });
  });

  it('detects reordered schema-2 lines', async () => {
    const dataDir = freshDataDir();
    const lines = await writeMixedChain(dataDir);
    await writeFile(path.join(dataDir, INDEX_FILENAME), `${[lines[0], lines[2], lines[1]].join('\n')}\n`);

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 2,
    });
  });

  it('marks corrupt JSON as invalid at that line', async () => {
    const dataDir = freshDataDir();
    const lines = await writeMixedChain(dataDir);
    await writeFile(path.join(dataDir, INDEX_FILENAME), `${lines[0]}\n{bad json\n${lines[2]}\n`);

    await expect(verifyChain({ path: path.join(dataDir, INDEX_FILENAME) })).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 2,
    });
  });
});

describe('findByPieceCid', () => {
  it('returns the newest matching entry when duplicates exist', async () => {
    const dataDir = freshDataDir();
    const oldEntry = entry({ sessionId: 'old', pieceCid: 'bafkziduplicate' });
    const newEntry = entry({ sessionId: 'new', pieceCid: 'bafkziduplicate' });
    await writeIndex(dataDir, [JSON.stringify(oldEntry), JSON.stringify(newEntry)]);

    await expect(findByPieceCid('bafkziduplicate', { dataDir })).resolves.toEqual(newEntry);
  });

  it('returns undefined for an unknown piece CID', async () => {
    const dataDir = freshDataDir();
    await writeIndex(dataDir, [JSON.stringify(entry())]);
    await expect(findByPieceCid('bafkzimissing', { dataDir })).resolves.toBeUndefined();
  });
});

describe('listEntries', () => {
  it('lists entries newest first and reports total before limit', async () => {
    const dataDir = freshDataDir();
    const first = entry({ sessionId: 'first' });
    const second = entry({ sessionId: 'second' });
    const third = entry({ sessionId: 'third' });
    await writeIndex(dataDir, [JSON.stringify(first), JSON.stringify(second), JSON.stringify(third)]);

    const result = await listEntries({ dataDir, limit: 2 });
    expect(result.total).toBe(3);
    expect(result.entries.map((e) => e.sessionId)).toEqual(['third', 'second']);
  });

  it('clamps low and high limits to 1-100', async () => {
    const dataDir = freshDataDir();
    const entries = Array.from({ length: 120 }, (_v, i) => entry({ sessionId: `s-${i}` }));
    await writeIndex(dataDir, entries.map((e) => JSON.stringify(e)));

    expect((await listEntries({ dataDir, limit: 0 })).entries).toHaveLength(1);
    expect((await listEntries({ dataDir, limit: 500 })).entries).toHaveLength(100);
  });
});
