import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { SIZE_CONSTANTS } from '@filoz/synapse-sdk';
import { getDataDir, getProjectsDir, getWalletConfig } from './config.js';
import { encrypt, loadOrCreateKey } from './crypto.js';
import { getSynapse, type SynapseLike } from './filecoin.js';
import {
  appendIndexEntry,
  INDEX_FILENAME,
  type IndexEntry,
  type Schema2IndexEntryDraft,
} from './index-store.js';
import { redact as redactTranscript, type RedactionSummary } from './redact.js';
import { scanSessions } from './sessions.js';

export { INDEX_FILENAME, type IndexEntry };

export const SETUP_REMEDIATION =
  'run `npm run setup -- --deposit <USDFC>` in the filight repo to deposit USDFC and approve the Warm Storage operator, then retry';

export interface ArchiveOptions {
  latest?: boolean;
  sessionId?: string;
  path?: string;
  dryRun?: boolean;
  redact?: boolean;
}

/** Test-injection points; production callers pass nothing. */
export interface ArchiveDeps {
  projectsDir?: string;
  dataDir?: string;
  synapse?: SynapseLike;
  network?: string;
  sizeConstants?: { minUploadSize: number; maxUploadSize: number };
}

export interface ArchiveOutcome {
  dryRun: boolean;
  sessionId: string;
  sourcePath: string;
  plaintextSha256: string;
  redactedSha256: string;
  redactions: RedactionSummary[];
  sizes: { raw: number; gzip: number; encrypted: number };
  network: string;
  durationMs: number;
  schema?: 2;
  prevHash?: string;
  pieceCid?: string;
  uploadComplete?: boolean;
  copies?: number;
  timestamp?: string;
  warning?: string;
  estimatedCosts?: unknown;
}

async function resolveSource(
  opts: ArchiveOptions,
  projectsDir: string,
): Promise<{ sessionId: string; sourcePath: string }> {
  const selectors: string[] = [];
  if (opts.latest === true) selectors.push('latest');
  if (opts.sessionId !== undefined) selectors.push('sessionId');
  if (opts.path !== undefined) selectors.push('path');
  if (selectors.length !== 1) {
    throw new Error(
      `exactly one of latest/sessionId/path must be provided (got ${selectors.length === 0 ? 'none' : selectors.join(' + ')})`,
    );
  }

  if (opts.path !== undefined) {
    const abs = path.resolve(opts.path);
    let stats;
    try {
      stats = await fs.stat(abs);
    } catch {
      throw new Error(`no readable file at ${abs}`);
    }
    if (!stats.isFile()) {
      throw new Error(`${abs} is not a file`);
    }
    return { sessionId: path.basename(abs, '.jsonl'), sourcePath: abs };
  }

  const sessions = await scanSessions(projectsDir);

  if (opts.sessionId !== undefined) {
    const matches = sessions.filter((s) => s.sessionId === opts.sessionId);
    if (matches.length === 0) {
      throw new Error(`session "${opts.sessionId}" not found under ${projectsDir}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `session id "${opts.sessionId}" is ambiguous (${matches.length} files) — archive by explicit path instead: ${matches.map((m) => m.path).join(', ')}`,
      );
    }
    const match = matches[0]!;
    return { sessionId: match.sessionId, sourcePath: match.path };
  }

  const newest = sessions[0];
  if (newest === undefined) {
    throw new Error(`no sessions found under ${projectsDir}`);
  }
  return { sessionId: newest.sessionId, sourcePath: newest.path };
}

/**
 * redact → gzip → AES-256-GCM → Warm Storage upload → hash-chained index append.
 * Reads transcript bytes only to hash/redact/compress/encrypt them. Never logs
 * transcript content or matched secret values. Never moves funds: preflight is
 * read-only and failure returns remediation instructions instead.
 */
export async function archiveSession(
  opts: ArchiveOptions,
  deps: ArchiveDeps = {},
): Promise<ArchiveOutcome> {
  const started = Date.now();
  const projectsDir = deps.projectsDir ?? getProjectsDir();
  const dataDir = deps.dataDir ?? getDataDir();

  const { sessionId, sourcePath } = await resolveSource(opts, projectsDir);

  const raw = await fs.readFile(sourcePath);
  const plaintextSha256 = createHash('sha256').update(raw).digest('hex');
  const redaction =
    opts.redact === false
      ? { output: raw, redactions: [] as RedactionSummary[] }
      : redactTranscript(raw);
  const sealedPlaintext = redaction.output;
  const redactedSha256 = createHash('sha256').update(sealedPlaintext).digest('hex');
  const gzipped = gzipSync(sealedPlaintext);
  const key = await loadOrCreateKey(dataDir);
  const blob = encrypt(gzipped, key);
  const sizes = { raw: sealedPlaintext.length, gzip: gzipped.length, encrypted: blob.length };

  const { minUploadSize, maxUploadSize } = deps.sizeConstants ?? {
    minUploadSize: Number(SIZE_CONSTANTS.MIN_UPLOAD_SIZE),
    maxUploadSize: Number(SIZE_CONSTANTS.MAX_UPLOAD_SIZE),
  };
  if (blob.length < minUploadSize) {
    throw new Error(
      `encrypted blob is ${blob.length} bytes, below the Warm Storage minimum upload size of ${minUploadSize} bytes`,
    );
  }
  if (blob.length > maxUploadSize) {
    throw new Error(
      `encrypted blob is ${blob.length} bytes, above the Warm Storage maximum upload size of ${maxUploadSize} bytes`,
    );
  }

  let synapse: SynapseLike;
  let network: string;
  if (deps.synapse !== undefined) {
    synapse = deps.synapse;
    network = deps.network ?? 'calibration';
  } else {
    const cfg = getWalletConfig();
    network = cfg.network;
    synapse = getSynapse(cfg);
  }

  if (opts.dryRun === true) {
    const estimatedCosts = await synapse.storage.getUploadCosts({ dataSize: BigInt(blob.length) });
    return {
      dryRun: true,
      sessionId,
      sourcePath,
      plaintextSha256,
      redactedSha256,
      redactions: redaction.redactions,
      sizes,
      network,
      estimatedCosts,
      durationMs: Date.now() - started,
    };
  }

  const [deposited, approval] = await Promise.all([
    synapse.payments.balance({ token: 'USDFC' }),
    synapse.payments.serviceApproval({ token: 'USDFC' }),
  ]);
  const problems: string[] = [];
  if (deposited <= 0n) problems.push('no USDFC deposited in the payments contract');
  if (!approval.isApproved) problems.push('Warm Storage operator approval is missing');
  if (problems.length > 0) {
    throw new Error(`archive preflight failed: ${problems.join('; ')} — ${SETUP_REMEDIATION}`);
  }

  const result = await synapse.storage.upload(blob);

  const draft: Schema2IndexEntryDraft = {
    schema: 2,
    sessionId,
    sourcePath,
    pieceCid: String(result.pieceCid),
    plaintextSha256,
    redactedSha256,
    redactions: redaction.redactions,
    sizes,
    network,
    uploadComplete: result.complete,
    copies: result.copies.length,
    timestamp: new Date().toISOString(),
  };
  const entry = await appendIndexEntry(dataDir, draft);

  const outcome: ArchiveOutcome = { dryRun: false, ...entry, durationMs: Date.now() - started };
  if (!result.complete) {
    outcome.warning = `upload incomplete: ${result.copies.length}/${result.requestedCopies} copies confirmed (${result.failedAttempts.length} failed attempts) — verify piece status later`;
  }
  return outcome;
}
