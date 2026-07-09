import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { INDEX_FILENAME } from '../src/archive.js';
import type { SynapseLike } from '../src/filecoin.js';
import { DEFAULT_HOOK_CONFIG, type HookConfig } from '../src/hook-config.js';
import { runArchiveHook } from '../src/hook-archive.js';
import { appendIndexEntry, verifyChain } from '../src/index-store.js';

let base: string;
let dataDir: string;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function largeTranscript(): string {
  return `${JSON.stringify({ pad: randomBytes(2048).toString('hex') })}\n`;
}

async function writeSession(project: string, sessionId = 'session-1', content = largeTranscript()): Promise<string> {
  const projectDir = path.join(base, 'projects', project);
  await mkdir(projectDir, { recursive: true });
  const sourcePath = path.join(projectDir, `${sessionId}.jsonl`);
  await writeFile(sourcePath, content);
  return sourcePath;
}

function stubSynapse() {
  const synapse = {
    client: { account: { address: '0x1111111111111111111111111111111111111111' } },
    payments: {
      balance: vi.fn(async () => 10n ** 18n),
      walletBalance: vi.fn(async () => 10n ** 18n),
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
      upload: vi.fn(async (data: Uint8Array) => ({
        pieceCid: 'bafkzihookarchive',
        size: data.length,
        requestedCopies: 1,
        complete: true,
        copies: [{}],
        failedAttempts: [],
      })),
      getUploadCosts: vi.fn(async () => ({})),
      download: vi.fn(async () => new Uint8Array()),
      getDefaultContext: vi.fn(async () => ({
        pieceStatus: vi.fn(async () => null),
        getPieceUrl: vi.fn(() => 'https://example.invalid/piece'),
      })),
    },
  } satisfies SynapseLike;
  return synapse;
}

function loadConfig(config: HookConfig) {
  return async () => config;
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-hook-archive-test-'));
  dataDir = path.join(base, 'data');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('runArchiveHook', () => {
  it('exits 0 and skips before upload when no hook key is available', async () => {
    const archive = vi.fn();
    const logs: string[] = [];

    await expect(
      runArchiveHook('/tmp/nope.jsonl', {
        dataDir,
        walletAvailable: () => false,
        archive,
        log: (message) => {
          logs.push(message);
        },
      }),
    ).resolves.toBe(0);

    expect(archive).not.toHaveBeenCalled();
    expect(logs).toEqual(['skip: no key']);
  });

  it('skips transcripts below the size floor', async () => {
    const sourcePath = await writeSession('-Users-test-Tiny', 'tiny', 'short\n');
    const archive = vi.fn();
    const logs: string[] = [];

    await runArchiveHook(sourcePath, {
      dataDir,
      walletAvailable: () => true,
      loadConfig: loadConfig({ ...DEFAULT_HOOK_CONFIG, minBytes: 100 }),
      archive,
      log: (message) => {
        logs.push(message);
      },
    });

    expect(archive).not.toHaveBeenCalled();
    expect(logs[0]).toMatch(/skip: below floor/);
  });

  it('skips excluded projects', async () => {
    const sourcePath = await writeSession('-Users-test-Blocked');
    const archive = vi.fn();
    const logs: string[] = [];

    await runArchiveHook(sourcePath, {
      dataDir,
      walletAvailable: () => true,
      loadConfig: loadConfig({ ...DEFAULT_HOOK_CONFIG, excludeProjects: ['-Users-test-Blocked'] }),
      archive,
      log: (message) => {
        logs.push(message);
      },
    });

    expect(archive).not.toHaveBeenCalled();
    expect(logs).toEqual(['skip: filtered (-Users-test-Blocked)']);
  });

  it('skips unchanged session content using the newest index entry', async () => {
    const content = Buffer.from(largeTranscript());
    const sourcePath = await writeSession('-Users-test-Dedup', 'dedup-session', content.toString('utf8'));
    await appendIndexEntry(dataDir, {
      schema: 2,
      sessionId: 'dedup-session',
      sourcePath,
      pieceCid: 'bafkzidedup',
      plaintextSha256: sha256(content),
      redactedSha256: sha256(content),
      redactions: [],
      sizes: { raw: content.length, gzip: content.length, encrypted: content.length },
      network: 'calibration',
      uploadComplete: true,
      copies: 1,
      timestamp: '2026-07-09T00:00:00.000Z',
    });
    const archive = vi.fn();
    const logs: string[] = [];

    await runArchiveHook(sourcePath, {
      dataDir,
      walletAvailable: () => true,
      archive,
      log: (message) => {
        logs.push(message);
      },
    });

    expect(archive).not.toHaveBeenCalled();
    expect(logs).toEqual(['skip: unchanged']);
  });

  it('archives changed content once and appends the schema-2 index', async () => {
    const sourcePath = await writeSession('-Users-test-Archive', 'archive-session');
    const synapse = stubSynapse();
    const logs: string[] = [];

    await runArchiveHook(sourcePath, {
      dataDir,
      walletAvailable: () => true,
      archiveDeps: {
        synapse,
        projectsDir: path.join(base, 'projects'),
        sizeConstants: { minUploadSize: 1, maxUploadSize: 10_000_000 },
      },
      log: (message) => {
        logs.push(message);
      },
    });

    expect(synapse.storage.upload).toHaveBeenCalledTimes(1);
    expect(logs).toEqual(['archived bafkzihookarchive']);
    const lines = (await readFile(path.join(dataDir, INDEX_FILENAME), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ schema: 2, sessionId: 'archive-session' });
    await expect(verifyChain({ dataDir })).resolves.toMatchObject({ valid: true, entries: 1 });
  });

  it('catches archive errors and still exits 0', async () => {
    const sourcePath = await writeSession('-Users-test-Throws');
    const logs: string[] = [];

    await expect(
      runArchiveHook(sourcePath, {
        dataDir,
        walletAvailable: () => true,
        archive: async () => {
          throw new Error('upload unavailable');
        },
        log: (message) => {
          logs.push(message);
        },
      }),
    ).resolves.toBe(0);

    expect(logs).toEqual(['error: upload unavailable']);
  });
});
