import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { INDEX_FILENAME, type IndexEntry } from '../src/archive.js';
import { findByPieceCid, listEntries, readIndex } from '../src/index-store.js';

let base: string;
let counter = 0;

function freshDataDir(): string {
  counter += 1;
  return path.join(base, `data-${counter}`);
}

function entry(overrides: Partial<IndexEntry> = {}): IndexEntry {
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
