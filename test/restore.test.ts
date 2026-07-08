import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { INDEX_FILENAME, type IndexEntry } from '../src/archive.js';
import { KEY_FILENAME, encrypt, generateKey } from '../src/crypto.js';
import type { SynapseLike } from '../src/filecoin.js';
import { restoreSession } from '../src/restore.js';

let base: string;
let dataDir: string;

const PIECE_CID = 'bafkzirestorepiececid';
const SESSION_ID = '12345678-1234-1234-1234-123456789abc';
const RAW = Buffer.from('{"type":"summary","message":"restored byte-equal"}\n');

function stubSynapse(blob: Uint8Array) {
  const synapse = {
    client: { account: { address: '0x1111111111111111111111111111111111111111' } },
    payments: {
      balance: vi.fn(async () => 1n),
      walletBalance: vi.fn(async () => 1n),
      decimals: () => 18,
      serviceApproval: vi.fn(async () => ({
        isApproved: true,
        rateAllowance: 1n,
        lockupAllowance: 1n,
        rateUsage: 0n,
        lockupUsage: 0n,
        maxLockupPeriod: 1n,
      })),
    },
    storage: {
      upload: vi.fn(async () => ({
        pieceCid: PIECE_CID,
        size: 0,
        requestedCopies: 1,
        complete: true,
        copies: [{}],
        failedAttempts: [],
      })),
      getUploadCosts: vi.fn(async () => ({})),
      download: vi.fn(async () => blob),
      getDefaultContext: vi.fn(async () => ({
        pieceStatus: vi.fn(async () => null),
        getPieceUrl: vi.fn(() => 'https://example.invalid/piece'),
      })),
    },
  } satisfies SynapseLike;
  return synapse;
}

async function writeKey(key: Buffer): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, KEY_FILENAME), `${key.toString('hex')}\n`, { mode: 0o600 });
}

async function writeIndex(entry: IndexEntry): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, INDEX_FILENAME), `${JSON.stringify(entry)}\n`);
}

function makeBlob(raw = RAW, key = generateKey()): { key: Buffer; blob: Buffer; entry: IndexEntry } {
  const gzipped = gzipSync(raw);
  const blob = encrypt(gzipped, key);
  const entry: IndexEntry = {
    schema: 1,
    sessionId: SESSION_ID,
    sourcePath: `/tmp/${SESSION_ID}.jsonl`,
    pieceCid: PIECE_CID,
    plaintextSha256: createHash('sha256').update(raw).digest('hex'),
    sizes: { raw: raw.length, gzip: gzipped.length, encrypted: blob.length },
    network: 'calibration',
    uploadComplete: true,
    copies: 2,
    timestamp: '2026-07-07T01:16:33.000Z',
  };
  return { key, blob, entry };
}

function makeSchema2Blob(
  original: Buffer,
  redacted: Buffer,
  key = generateKey(),
): { key: Buffer; blob: Buffer; entry: IndexEntry } {
  const gzipped = gzipSync(redacted);
  const blob = encrypt(gzipped, key);
  const entry: IndexEntry = {
    schema: 2,
    sessionId: SESSION_ID,
    sourcePath: `/tmp/${SESSION_ID}.jsonl`,
    pieceCid: PIECE_CID,
    plaintextSha256: createHash('sha256').update(original).digest('hex'),
    redactedSha256: createHash('sha256').update(redacted).digest('hex'),
    redactions: [{ rule: 'evm-private-key', count: 1 }],
    prevHash: '0'.repeat(64),
    sizes: { raw: redacted.length, gzip: gzipped.length, encrypted: blob.length },
    network: 'calibration',
    uploadComplete: true,
    copies: 2,
    timestamp: '2026-07-07T01:16:33.000Z',
  };
  return { key, blob, entry };
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-restore-test-'));
  dataDir = path.join(base, 'data');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('restoreSession', () => {
  it('downloads, decrypts, gunzips, verifies, and writes a byte-equal file', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const synapse = stubSynapse(blob);
    const output = path.join(base, 'out', 'restored.jsonl');

    const result = await restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse });

    expect(await readFile(output)).toEqual(RAW);
    expect(result).toMatchObject({
      pieceCid: PIECE_CID,
      sessionId: SESSION_ID,
      outputPath: output,
      bytesWritten: RAW.length,
      plaintextSha256: entry.plaintextSha256,
      hashVerified: true,
      indexEntry: true,
    });
    expect(synapse.storage.download).toHaveBeenCalledWith({ pieceCid: PIECE_CID, withCDN: undefined });
  });

  it('verifies schema-2 restores against redactedSha256', async () => {
    const original = Buffer.from(`secret=0x${'a'.repeat(64)}\n`);
    const redacted = Buffer.from('secret=[FILIGHT-REDACTED:evm-private-key:abcdef123456]\n');
    const { key, blob, entry } = makeSchema2Blob(original, redacted);
    await writeKey(key);
    await writeIndex(entry);
    const output = path.join(base, 'out', 'redacted.jsonl');

    const result = await restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse: stubSynapse(blob) });

    expect(await readFile(output)).toEqual(redacted);
    expect(result).toMatchObject({
      plaintextSha256: entry.plaintextSha256,
      redactedSha256: entry.schema === 2 ? entry.redactedSha256 : undefined,
      restoredSha256: entry.schema === 2 ? entry.redactedSha256 : undefined,
      hashVerified: true,
    });
  });

  it('hard-errors on a tampered blob and leaves no output or temp file', async () => {
    const { key, blob, entry } = makeBlob();
    blob[15]! ^= 0xff;
    await writeKey(key);
    await writeIndex(entry);
    const outputDir = path.join(base, 'out');
    await mkdir(outputDir);
    const output = path.join(outputDir, 'restored.jsonl');

    await expect(
      restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse: stubSynapse(blob) }),
    ).rejects.toThrow(/ciphertext failed authentication/);
    await expect(readFile(output)).rejects.toThrow();
    expect(await readdir(outputDir)).toEqual([]);
  });

  it('hard-errors with the wrong key and leaves no output or temp file', async () => {
    const { blob, entry } = makeBlob();
    await writeKey(generateKey());
    await writeIndex(entry);
    const outputDir = path.join(base, 'out');
    await mkdir(outputDir);
    const output = path.join(outputDir, 'restored.jsonl');

    await expect(
      restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse: stubSynapse(blob) }),
    ).rejects.toThrow(/ciphertext failed authentication/);
    await expect(readFile(output)).rejects.toThrow();
    expect(await readdir(outputDir)).toEqual([]);
  });

  it('hard-errors on an index hash mismatch before leaving a file', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex({ ...entry, plaintextSha256: '0'.repeat(64) });
    const outputDir = path.join(base, 'out');
    await mkdir(outputDir);
    const output = path.join(outputDir, 'restored.jsonl');

    await expect(
      restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse: stubSynapse(blob) }),
    ).rejects.toThrow(/plaintext hash mismatch/);
    await expect(readFile(output)).rejects.toThrow();
    expect(await readdir(outputDir)).toEqual([]);
  });

  it('proceeds for an unknown piece CID with index checks skipped', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    const output = path.join(base, 'out', 'unknown.jsonl');

    const result = await restoreSession(
      { pieceCid: entry.pieceCid, output },
      { dataDir, synapse: stubSynapse(blob) },
    );

    expect(await readFile(output)).toEqual(RAW);
    expect(result.indexEntry).toBe(false);
    expect(result.hashVerified).toBe(false);
    expect(result.sessionId).toBeUndefined();
  });

  it('refuses output paths under the Claude directory', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const synapse = stubSynapse(blob);
    const claudeDir = path.join(base, '.claude');

    await expect(
      restoreSession(
        { pieceCid: PIECE_CID, output: path.join(claudeDir, 'projects', 'bad.jsonl') },
        { dataDir, synapse, claudeDir },
      ),
    ).rejects.toThrow(/read-only Claude directory/);
    expect(synapse.storage.download).not.toHaveBeenCalled();
  });

  it('refuses to overwrite an existing output file', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const synapse = stubSynapse(blob);
    const output = path.join(base, 'already.jsonl');
    await writeFile(output, 'do not overwrite');

    await expect(
      restoreSession({ pieceCid: PIECE_CID, output }, { dataDir, synapse }),
    ).rejects.toThrow(/already exists/);
    expect(await readFile(output, 'utf8')).toBe('do not overwrite');
    expect(synapse.storage.download).not.toHaveBeenCalled();
  });

  it('uses the default restored directory with 0700 permissions', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const now = () => new Date('2027-01-15T08:00:00.000Z');
    const unixTs = Math.floor(now().getTime() / 1000);

    const result = await restoreSession(
      { pieceCid: PIECE_CID },
      { dataDir, synapse: stubSynapse(blob), now },
    );

    expect(result.outputPath).toBe(path.join(dataDir, 'restored', `${SESSION_ID}-${unixTs}.jsonl`));
    expect(await readFile(result.outputPath)).toEqual(RAW);
    expect((await stat(path.join(dataDir, 'restored'))).mode & 0o777).toBe(0o700);
  });
});
