import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { INDEX_FILENAME, type IndexEntry } from '../src/archive.js';
import { KEY_FILENAME, encrypt, generateKey } from '../src/crypto.js';
import type { PieceStatusLike, SynapseLike } from '../src/filecoin.js';
import { type DeepVerifyOutcome, verifySession } from '../src/verify.js';

let base: string;
let dataDir: string;

const PIECE_CID = 'bafkziverifypiececid';
const SESSION_ID = '87654321-4321-4321-4321-cba987654321';
const RAW = Buffer.from('{"type":"verify","message":"deep check"}\n');

interface StubOptions {
  blob?: Uint8Array;
  status?: PieceStatusLike | null;
  downloadError?: Error;
}

function stubSynapse(opts: StubOptions = {}) {
  const pieceStatus = vi.fn(async () => opts.status ?? null);
  const getPieceUrl = vi.fn(() => `https://example.invalid/piece/${PIECE_CID}`);
  const download = vi.fn(async () => {
    if (opts.downloadError !== undefined) throw opts.downloadError;
    return opts.blob ?? new Uint8Array();
  });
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
      download,
      getDefaultContext: vi.fn(async () => ({ pieceStatus, getPieceUrl })),
    },
  } satisfies SynapseLike;
  return { synapse, pieceStatus, getPieceUrl, download };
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
    redactions: [{ rule: 'env-assignment', count: 1 }],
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
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-verify-test-'));
  dataDir = path.join(base, 'data');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('verifySession shallow', () => {
  it('maps pieceStatus null to found false without downloading', async () => {
    const { synapse, download } = stubSynapse({ status: null });

    const result = await verifySession({ pieceCid: PIECE_CID }, { dataDir, synapse });

    expect(result).toMatchObject({
      pieceCid: PIECE_CID,
      found: false,
      dataSetLastProven: null,
      dataSetNextProofDue: null,
      retrievalUrl: null,
      pieceUrl: `https://example.invalid/piece/${PIECE_CID}`,
      indexEntry: false,
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('maps PDP fields and stays bigint-safe through the JSON result path', async () => {
    const { entry } = makeBlob();
    await writeIndex(entry);
    const status: PieceStatusLike = {
      dataSetLastProven: new Date('2026-07-07T01:00:00.000Z'),
      dataSetNextProofDue: new Date('2026-07-08T01:00:00.000Z'),
      retrievalUrl: 'https://provider.invalid/retrieve',
      pieceId: 123n,
      inChallengeWindow: false,
      hoursUntilChallengeWindow: 12,
      isProofOverdue: false,
    };
    const { synapse } = stubSynapse({ status });

    const result = await verifySession({ pieceCid: PIECE_CID }, { dataDir, synapse });
    const json = JSON.stringify(
      result,
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    );

    expect(result).toMatchObject({
      found: true,
      retrievalUrl: 'https://provider.invalid/retrieve',
      pieceUrl: `https://example.invalid/piece/${PIECE_CID}`,
      pieceId: 123n,
      indexEntry: true,
      sessionId: SESSION_ID,
    });
    expect(json).toContain('2026-07-07T01:00:00.000Z');
    expect(json).toContain('"pieceId": "123"');
  });
});

describe('verifySession deep', () => {
  it('authenticates, decrypts, gunzips, and matches hash and size in memory', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const { synapse, download } = stubSynapse({ blob });

    const result = (await verifySession(
      { pieceCid: PIECE_CID, deep: true },
      { dataDir, synapse },
    )) as DeepVerifyOutcome;

    expect(result.ciphertextAuthentic).toBe(true);
    expect(result.plaintextHashMatch).toBe(true);
    expect(result.sizeMatch).toBe(true);
    expect(result.plaintextSha256).toBe(entry.plaintextSha256);
    expect(download).toHaveBeenCalledWith({ pieceCid: PIECE_CID, withCDN: undefined });
  });

  it('matches schema-2 deep verification against redactedSha256', async () => {
    const original = Buffer.from('API_TOKEN=super-secret-value\n');
    const redacted = Buffer.from('API_TOKEN=[FILIGHT-REDACTED:env-assignment:abcdef123456]\n');
    const { key, blob, entry } = makeSchema2Blob(original, redacted);
    await writeKey(key);
    await writeIndex(entry);

    const result = (await verifySession(
      { pieceCid: PIECE_CID, deep: true },
      { dataDir, synapse: stubSynapse({ blob }).synapse },
    )) as DeepVerifyOutcome;

    expect(result.ciphertextAuthentic).toBe(true);
    expect(result.plaintextHashMatch).toBe(true);
    expect(result.sizeMatch).toBe(true);
    expect(result.plaintextSha256).toBe(entry.plaintextSha256);
    expect(result.redactedSha256).toBe(entry.schema === 2 ? entry.redactedSha256 : undefined);
    expect(result.restoredSha256).toBe(entry.schema === 2 ? entry.redactedSha256 : undefined);
  });

  it('reports tampered ciphertext as data instead of throwing', async () => {
    const { key, blob, entry } = makeBlob();
    blob[12]! ^= 0xff;
    await writeKey(key);
    await writeIndex(entry);

    const result = (await verifySession(
      { pieceCid: PIECE_CID, deep: true },
      { dataDir, synapse: stubSynapse({ blob }).synapse },
    )) as DeepVerifyOutcome;

    expect(result.ciphertextAuthentic).toBe(false);
    expect(result.plaintextHashMatch).toBe(false);
    expect(result.sizeMatch).toBe(false);
    expect(result.plaintextSha256).toBeUndefined();
  });

  it('reports wrong-key authentication failure as data instead of throwing', async () => {
    const { blob, entry } = makeBlob();
    await writeKey(generateKey());
    await writeIndex(entry);

    const result = (await verifySession(
      { pieceCid: PIECE_CID, deep: true },
      { dataDir, synapse: stubSynapse({ blob }).synapse },
    )) as DeepVerifyOutcome;

    expect(result.ciphertextAuthentic).toBe(false);
    expect(result.plaintextHashMatch).toBe(false);
    expect(result.sizeMatch).toBe(false);
  });

  it('skips hash and size comparisons for an unknown piece CID', async () => {
    const { key, blob, entry } = makeBlob();
    await writeKey(key);

    const result = (await verifySession(
      { pieceCid: entry.pieceCid, deep: true },
      { dataDir, synapse: stubSynapse({ blob }).synapse },
    )) as DeepVerifyOutcome;

    expect(result.indexEntry).toBe(false);
    expect(result.ciphertextAuthentic).toBe(true);
    expect(result.plaintextHashMatch).toBeNull();
    expect(result.sizeMatch).toBeNull();
    expect(result.plaintextSha256).toBe(entry.plaintextSha256);
  });

  it('passes withCDN to downloads and explains CDN retry on failure', async () => {
    const { key, entry } = makeBlob();
    await writeKey(key);
    await writeIndex(entry);
    const { synapse, download } = stubSynapse({ downloadError: new Error('cdn unavailable') });

    await expect(
      verifySession({ pieceCid: PIECE_CID, deep: true, withCDN: true }, { dataDir, synapse }),
    ).rejects.toThrow(/retry without withCDN/);
    expect(download).toHaveBeenCalledWith({ pieceCid: PIECE_CID, withCDN: true });
  });
});
