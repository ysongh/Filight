import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { INDEX_FILENAME, archiveSession } from '../src/archive.js';
import { decrypt, loadKey } from '../src/crypto.js';
import type { SynapseLike } from '../src/filecoin.js';
import { GENESIS_PREV_HASH, verifyChain } from '../src/index-store.js';

let base: string;
let projectsDir: string;
const OLD_SESSION = 'aaaaaaaa-0000-0000-0000-00000000000a';
const NEW_SESSION = 'bbbbbbbb-0000-0000-0000-00000000000b';
// Random hex keeps the gzip above the real 127-byte Warm Storage minimum.
const OLD_CONTENT = `${JSON.stringify({ pad: randomBytes(512).toString('hex') })}\n`;
const NEW_CONTENT = `newest transcript marker ${randomBytes(1024).toString('hex')}\n`;

let dataDirCounter = 0;
function freshDataDir(): string {
  dataDirCounter += 1;
  return path.join(base, `data-${dataDirCounter}`);
}

interface StubOptions {
  deposited?: bigint;
  approved?: boolean;
  complete?: boolean;
}

function stubSynapse(overrides: StubOptions = {}) {
  const complete = overrides.complete ?? true;
  const synapse = {
    client: { account: { address: '0x1111111111111111111111111111111111111111' } },
    payments: {
      balance: vi.fn(async () => overrides.deposited ?? 10n ** 18n),
      walletBalance: vi.fn(async () => 10n ** 18n),
      decimals: () => 18,
      serviceApproval: vi.fn(async () => ({
        isApproved: overrides.approved ?? true,
        rateAllowance: 1n,
        lockupAllowance: 1n,
        rateUsage: 0n,
        lockupUsage: 0n,
        maxLockupPeriod: 2880n,
      })),
    },
    storage: {
      upload: vi.fn(async (data: Uint8Array) => ({
        pieceCid: 'bafkziacmefakepiececid',
        size: data.length,
        requestedCopies: 1,
        complete,
        copies: complete ? [{}] : [],
        failedAttempts: complete ? [] : [{}],
      })),
      getUploadCosts: vi.fn(async () => ({ depositNeeded: 123n, ready: true })),
      download: vi.fn(async () => new Uint8Array()),
      getDefaultContext: vi.fn(async () => ({
        pieceStatus: vi.fn(async () => null),
        getPieceUrl: vi.fn(() => 'https://example.invalid/piece'),
      })),
    },
  } satisfies SynapseLike;
  return synapse;
}

beforeAll(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-archive-test-'));
  projectsDir = path.join(base, 'projects');
  const projA = path.join(projectsDir, '-Users-test-Desktop-Alpha');
  const projB = path.join(projectsDir, '-Users-test-Desktop-Beta');
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  await writeFile(path.join(projA, `${OLD_SESSION}.jsonl`), OLD_CONTENT);
  await writeFile(path.join(projB, `${NEW_SESSION}.jsonl`), NEW_CONTENT);
  await utimes(path.join(projA, `${OLD_SESSION}.jsonl`), new Date(), new Date('2026-01-01T00:00:00Z'));
  await utimes(path.join(projB, `${NEW_SESSION}.jsonl`), new Date(), new Date('2026-06-01T00:00:00Z'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('selector resolution', () => {
  it('rejects zero selectors', async () => {
    await expect(
      archiveSession({}, { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() }),
    ).rejects.toThrow(/exactly one of latest\/sessionId\/path/);
  });

  it('rejects multiple selectors', async () => {
    await expect(
      archiveSession(
        { latest: true, sessionId: NEW_SESSION },
        { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
      ),
    ).rejects.toThrow(/latest \+ sessionId/);
  });

  it('latest resolves the most recently modified session', async () => {
    const result = await archiveSession(
      { latest: true },
      { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
    );
    expect(result.sessionId).toBe(NEW_SESSION);
  });

  it('sessionId resolves the matching session', async () => {
    const result = await archiveSession(
      { sessionId: OLD_SESSION },
      { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
    );
    expect(result.sessionId).toBe(OLD_SESSION);
    expect(result.sourcePath).toContain('-Users-test-Desktop-Alpha');
  });

  it('unknown sessionId errors', async () => {
    await expect(
      archiveSession(
        { sessionId: 'ffffffff-0000-0000-0000-000000000000' },
        { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
      ),
    ).rejects.toThrow(/not found/);
  });

  it('path resolves a direct file', async () => {
    const direct = path.join(projectsDir, '-Users-test-Desktop-Beta', `${NEW_SESSION}.jsonl`);
    const result = await archiveSession(
      { path: direct },
      { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
    );
    expect(result.sessionId).toBe(NEW_SESSION);
    expect(result.sourcePath).toBe(direct);
  });

  it('missing path errors', async () => {
    await expect(
      archiveSession(
        { path: path.join(base, 'nope.jsonl') },
        { projectsDir, dataDir: freshDataDir(), synapse: stubSynapse() },
      ),
    ).rejects.toThrow(/no readable file/);
  });
});

describe('archive happy path', () => {
  it('uploads once and appends a schema-2 index entry', async () => {
    const synapse = stubSynapse();
    const dataDir = freshDataDir();
    const result = await archiveSession({ latest: true }, { projectsDir, dataDir, synapse });

    expect(synapse.storage.upload).toHaveBeenCalledTimes(1);
    expect(result.dryRun).toBe(false);
    expect(result.pieceCid).toBe('bafkziacmefakepiececid');
    expect(result.uploadComplete).toBe(true);
    expect(result.copies).toBe(1);
    expect(result.warning).toBeUndefined();
    expect(result.durationMs).toBeTypeOf('number');

    const rawBytes = Buffer.from(NEW_CONTENT);
    expect(result.plaintextSha256).toBe(createHash('sha256').update(rawBytes).digest('hex'));
    expect(result.redactedSha256).toBe(result.plaintextSha256);
    expect(result.redactions).toEqual([]);
    expect(result.sizes.raw).toBe(rawBytes.length);
    // encrypted = gzip + 12-byte nonce + 16-byte tag
    expect(result.sizes.encrypted).toBe(result.sizes.gzip + 28);

    const indexLines = (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8'))
      .trim()
      .split('\n');
    expect(indexLines).toHaveLength(1);
    const entry = JSON.parse(indexLines[0]!);
    expect(entry).toMatchObject({
      schema: 2,
      sessionId: NEW_SESSION,
      pieceCid: 'bafkziacmefakepiececid',
      network: 'calibration',
      uploadComplete: true,
      copies: 1,
      prevHash: GENESIS_PREV_HASH,
      redactedSha256: result.redactedSha256,
      redactions: [],
    });
    expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Uploaded blob is the encrypted one, not the raw transcript.
    const uploaded = synapse.storage.upload.mock.calls[0]![0] as Uint8Array;
    expect(uploaded.length).toBe(result.sizes.encrypted);
    expect(Buffer.from(uploaded).includes(Buffer.from('newest transcript marker'))).toBe(false);

    // Data dir was created private.
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
  });

  it('re-archiving the same session appends a second entry (snapshot semantics)', async () => {
    const synapse = stubSynapse();
    const dataDir = freshDataDir();
    await archiveSession({ latest: true }, { projectsDir, dataDir, synapse });
    await archiveSession({ latest: true }, { projectsDir, dataDir, synapse });
    const lines = (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('redacts secret-shaped transcript bytes before upload and records dual hashes', async () => {
    const secret = `0x${'d'.repeat(64)}`;
    const content = `leak ${secret} ${randomBytes(512).toString('hex')}\n`;
    const sourcePath = path.join(base, 'redact-me.jsonl');
    await writeFile(sourcePath, content);
    const synapse = stubSynapse();
    const dataDir = freshDataDir();

    const result = await archiveSession({ path: sourcePath }, { projectsDir, dataDir, synapse });

    const uploaded = Buffer.from(synapse.storage.upload.mock.calls[0]![0] as Uint8Array);
    const key = await loadKey(dataDir);
    const restoredPlaintext = gunzipSync(decrypt(uploaded, key)).toString('utf8');
    expect(restoredPlaintext).not.toContain(secret);
    expect(restoredPlaintext).toMatch(/\[FILIGHT-REDACTED:evm-private-key:[0-9a-f]{12}\]/);
    expect(result.redactions).toEqual([{ rule: 'evm-private-key', count: 1 }]);
    expect(result.plaintextSha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(result.redactedSha256).toBe(createHash('sha256').update(restoredPlaintext).digest('hex'));
    expect(result.redactedSha256).not.toBe(result.plaintextSha256);

    const [line] = (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8')).trim().split('\n');
    const entry = JSON.parse(line!);
    expect(entry).toMatchObject({
      schema: 2,
      plaintextSha256: result.plaintextSha256,
      redactedSha256: result.redactedSha256,
      redactions: [{ rule: 'evm-private-key', count: 1 }],
    });
  });

  it('honors redact:false while recording equal dual hashes and empty redactions', async () => {
    const secret = `0x${'e'.repeat(64)}`;
    const content = `keep ${secret} ${randomBytes(512).toString('hex')}\n`;
    const sourcePath = path.join(base, 'no-redact.jsonl');
    await writeFile(sourcePath, content);
    const synapse = stubSynapse();
    const dataDir = freshDataDir();

    const result = await archiveSession(
      { path: sourcePath, redact: false },
      { projectsDir, dataDir, synapse },
    );

    const uploaded = Buffer.from(synapse.storage.upload.mock.calls[0]![0] as Uint8Array);
    const key = await loadKey(dataDir);
    const restoredPlaintext = gunzipSync(decrypt(uploaded, key)).toString('utf8');
    expect(restoredPlaintext).toBe(content);
    expect(result.redactions).toEqual([]);
    expect(result.redactedSha256).toBe(result.plaintextSha256);
  });

  it('serializes concurrent archive index appends', async () => {
    const synapse = stubSynapse();
    const dataDir = freshDataDir();
    await Promise.all([
      archiveSession(
        { sessionId: OLD_SESSION },
        { projectsDir, dataDir, synapse, sizeConstants: { minUploadSize: 1, maxUploadSize: 10_000_000 } },
      ),
      archiveSession(
        { sessionId: NEW_SESSION },
        { projectsDir, dataDir, synapse, sizeConstants: { minUploadSize: 1, maxUploadSize: 10_000_000 } },
      ),
    ]);

    const indexPath = path.join(dataDir, INDEX_FILENAME);
    const lines = (await readFile(indexPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    await expect(verifyChain({ path: indexPath })).resolves.toMatchObject({
      valid: true,
      entries: 2,
      legacyEntries: 0,
    });
  });

  it('surfaces complete=false as a warning, not silent success', async () => {
    const synapse = stubSynapse({ complete: false });
    const result = await archiveSession(
      { latest: true },
      { projectsDir, dataDir: freshDataDir(), synapse },
    );
    expect(result.uploadComplete).toBe(false);
    expect(result.copies).toBe(0);
    expect(result.warning).toMatch(/upload incomplete/);
  });
});

describe('dryRun', () => {
  it('estimates costs without uploading or writing the index', async () => {
    const synapse = stubSynapse();
    const dataDir = freshDataDir();
    const direct = path.join(projectsDir, '-Users-test-Desktop-Beta', `${NEW_SESSION}.jsonl`);
    const result = await archiveSession({ path: direct, dryRun: true }, { projectsDir, dataDir, synapse });

    expect(result.dryRun).toBe(true);
    expect(result.estimatedCosts).toEqual({ depositNeeded: 123n, ready: true });
    expect(result.redactions).toEqual([]);
    expect(result.redactedSha256).toBe(result.plaintextSha256);
    expect(result.pieceCid).toBeUndefined();
    expect(synapse.storage.upload).not.toHaveBeenCalled();
    expect(synapse.storage.getUploadCosts).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(dataDir, INDEX_FILENAME))).rejects.toThrow();
  });

  it('includes the redaction scan summary without uploading or writing the index', async () => {
    const secret = `ghp_${'F'.repeat(36)}`;
    const sourcePath = path.join(base, 'dry-redact.jsonl');
    await writeFile(sourcePath, `dry ${secret} ${randomBytes(512).toString('hex')}\n`);
    const synapse = stubSynapse();
    const dataDir = freshDataDir();

    const result = await archiveSession({ path: sourcePath, dryRun: true }, { projectsDir, dataDir, synapse });

    expect(result.redactions).toEqual([{ rule: 'github-token', count: 1 }]);
    expect(result.redactedSha256).not.toBe(result.plaintextSha256);
    expect(synapse.storage.upload).not.toHaveBeenCalled();
    await expect(readFile(path.join(dataDir, INDEX_FILENAME))).rejects.toThrow();
  });
});

describe('payments preflight (never moves funds)', () => {
  it('fails with remediation when nothing is deposited', async () => {
    const synapse = stubSynapse({ deposited: 0n });
    await expect(
      archiveSession({ latest: true }, { projectsDir, dataDir: freshDataDir(), synapse }),
    ).rejects.toThrow(/no USDFC deposited.*npm run setup/s);
    expect(synapse.storage.upload).not.toHaveBeenCalled();
  });

  it('fails with remediation when the operator approval is missing', async () => {
    const synapse = stubSynapse({ approved: false });
    await expect(
      archiveSession({ latest: true }, { projectsDir, dataDir: freshDataDir(), synapse }),
    ).rejects.toThrow(/operator approval is missing.*npm run setup/s);
    expect(synapse.storage.upload).not.toHaveBeenCalled();
  });
});

describe('size guard', () => {
  it('rejects blobs below the minimum upload size', async () => {
    const synapse = stubSynapse();
    await expect(
      archiveSession(
        { latest: true },
        {
          projectsDir,
          dataDir: freshDataDir(),
          synapse,
          sizeConstants: { minUploadSize: 10_000_000, maxUploadSize: 20_000_000 },
        },
      ),
    ).rejects.toThrow(/below the Warm Storage minimum/);
    expect(synapse.storage.upload).not.toHaveBeenCalled();
  });

  it('rejects blobs above the maximum upload size', async () => {
    const synapse = stubSynapse();
    await expect(
      archiveSession(
        { latest: true },
        {
          projectsDir,
          dataDir: freshDataDir(),
          synapse,
          sizeConstants: { minUploadSize: 1, maxUploadSize: 10 },
        },
      ),
    ).rejects.toThrow(/above the Warm Storage maximum/);
    expect(synapse.storage.upload).not.toHaveBeenCalled();
  });
});
