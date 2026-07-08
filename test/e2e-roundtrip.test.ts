import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ArchiveOutcome } from '../src/archive.js';
import type { RestoreOutcome } from '../src/restore.js';
import { redact } from '../src/redact.js';
import { GENESIS_PREV_HASH, type VerifyChainResult } from '../src/index-store.js';
import { runE2ERoundTrip } from '../scripts/e2e-roundtrip.js';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function archiveOutcome(original: Buffer, redacted: Buffer, redactions: ArchiveOutcome['redactions']): ArchiveOutcome {
  return {
    dryRun: false,
    schema: 2,
    sessionId: 'e2e-session',
    sourcePath: '/tmp/original.jsonl',
    pieceCid: 'bafkzie2eroundtrip',
    plaintextSha256: sha256(original),
    redactedSha256: sha256(redacted),
    redactions,
    sizes: { raw: redacted.length, gzip: redacted.length + 10, encrypted: redacted.length + 38 },
    network: 'calibration',
    uploadComplete: true,
    copies: 1,
    timestamp: '2026-07-08T00:00:00.000Z',
    prevHash: GENESIS_PREV_HASH,
    durationMs: 1,
  };
}

function restoreOutcome(redacted: Buffer): RestoreOutcome {
  return {
    pieceCid: 'bafkzie2eroundtrip',
    sessionId: 'e2e-session',
    outputPath: '/tmp/restored.jsonl',
    bytesWritten: redacted.length,
    plaintextSha256: sha256(redacted),
    restoredSha256: sha256(redacted),
    redactedSha256: sha256(redacted),
    hashVerified: true,
    indexEntry: true,
    durationMs: 1,
  };
}

describe('runE2ERoundTrip', () => {
  it('compares restored bytes against locally redacted original bytes', async () => {
    const original = Buffer.from(`{"message":"FILIGHT_PRIVATE_KEY=0x${'a'.repeat(64)}"}\n`);
    const redacted = redact(original).output;
    const archived = archiveOutcome(original, redacted, [{ rule: 'env-assignment', count: 1 }]);
    const restored = restoreOutcome(redacted);
    const index: VerifyChainResult = {
      valid: true,
      entries: 1,
      legacyEntries: 0,
      headHash: GENESIS_PREV_HASH,
    };

    const evidence = await runE2ERoundTrip({
      archive: async () => archived,
      restore: async () => restored,
      readFile: async (filePath) => {
        if (filePath === archived.sourcePath) return original;
        if (filePath === restored.outputPath) return redacted;
        throw new Error(`unexpected path: ${filePath}`);
      },
      verifyIndex: async () => index,
    });

    expect(evidence).toMatchObject({
      ok: true,
      byteEqualToRedactedOriginal: true,
      redactionsApplied: 1,
      redactions: [{ rule: 'env-assignment', count: 1 }],
      index,
    });
  });

  it('also passes when no redactions were applied', async () => {
    const original = Buffer.from('plain transcript bytes\n');
    const archived = archiveOutcome(original, original, []);
    const restored = restoreOutcome(original);

    const evidence = await runE2ERoundTrip({
      archive: async () => archived,
      restore: async () => restored,
      readFile: async () => original,
      verifyIndex: async () => ({ valid: true, entries: 1, legacyEntries: 0, headHash: GENESIS_PREV_HASH }),
    });

    expect(evidence.redactionsApplied).toBe(0);
    expect(evidence.bytesCompared).toBe(original.length);
  });
});
