/**
 * Real Calibration round-trip harness.
 *
 * Requires FILIGHT_PRIVATE_KEY and funded/approved Warm Storage payments.
 * The script archives one session, retrieves it, then byte-compares the
 * restored file against a local redaction of the original transcript.
 */
import { promises as fs } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { archiveSession, type ArchiveOutcome } from '../src/archive.js';
import { redact, type RedactOutcome } from '../src/redact.js';
import { restoreSession, type RestoreOutcome } from '../src/restore.js';
import { verifyChain, type VerifyChainResult } from '../src/index-store.js';

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface E2ERoundTripDeps {
  archive?: () => Promise<ArchiveOutcome>;
  restore?: (pieceCid: string) => Promise<RestoreOutcome>;
  readFile?: (filePath: string) => Promise<Buffer>;
  redact?: (bytes: Buffer) => RedactOutcome;
  verifyIndex?: () => Promise<VerifyChainResult>;
}

export interface E2ERoundTripEvidence {
  ok: boolean;
  sessionId: string;
  sourcePath: string;
  pieceCid: string;
  outputPath: string;
  byteEqualToRedactedOriginal: boolean;
  redactionsApplied: number;
  redactions: ArchiveOutcome['redactions'];
  plaintextSha256: string;
  redactedSha256: string;
  restoredSha256: string;
  bytesCompared: number;
  index: VerifyChainResult;
}

function jsonReplacer(_key: string, value: unknown): JsonValue | string | number | boolean | null {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value as JsonValue;
}

function countRedactions(result: ArchiveOutcome): number {
  return result.redactions.reduce((total, item) => total + item.count, 0);
}

export async function runE2ERoundTrip(
  deps: E2ERoundTripDeps = {},
): Promise<E2ERoundTripEvidence> {
  const archive = deps.archive ?? (() => archiveSession({ latest: true }));
  const restore = deps.restore ?? ((pieceCid: string) => restoreSession({ pieceCid }));
  const readFile = deps.readFile ?? fs.readFile;
  const redactBytes = deps.redact ?? redact;
  const verifyIndex = deps.verifyIndex ?? (() => verifyChain());

  const archived = await archive();
  if (archived.pieceCid === undefined) {
    throw new Error('archive did not return a pieceCid');
  }

  const restored = await restore(archived.pieceCid);
  const originalBytes = await readFile(archived.sourcePath);
  const expectedBytes = redactBytes(originalBytes).output;
  const restoredBytes = await readFile(restored.outputPath);
  const byteEqualToRedactedOriginal = restoredBytes.equals(expectedBytes);
  if (!byteEqualToRedactedOriginal) {
    throw new Error('restored bytes differ from locally redacted original');
  }

  return {
    ok: true,
    sessionId: archived.sessionId,
    sourcePath: archived.sourcePath,
    pieceCid: archived.pieceCid,
    outputPath: restored.outputPath,
    byteEqualToRedactedOriginal,
    redactionsApplied: countRedactions(archived),
    redactions: archived.redactions,
    plaintextSha256: archived.plaintextSha256,
    redactedSha256: archived.redactedSha256,
    restoredSha256: restored.restoredSha256,
    bytesCompared: restoredBytes.length,
    index: await verifyIndex(),
  };
}

async function main(): Promise<void> {
  const evidence = await runE2ERoundTrip();
  process.stdout.write(`${JSON.stringify(evidence, jsonReplacer, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    process.stderr.write(
      `[filight e2e] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
