import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { getDataDir, getWalletConfig } from './config.js';
import { decrypt, loadKey } from './crypto.js';
import { getSynapse, type PieceStatusLike, type SynapseLike } from './filecoin.js';
import { findByPieceCid, type IndexEntry } from './index-store.js';

export interface VerifyOptions {
  pieceCid: string;
  deep?: boolean;
  withCDN?: boolean;
}

export interface VerifyDeps {
  dataDir?: string;
  synapse?: SynapseLike;
}

export interface ShallowVerifyOutcome {
  pieceCid: string;
  found: boolean;
  dataSetLastProven: Date | null;
  dataSetNextProofDue: Date | null;
  isProofOverdue?: boolean;
  inChallengeWindow?: boolean;
  hoursUntilChallengeWindow?: number;
  retrievalUrl: string | null;
  pieceUrl: string;
  pieceId?: bigint;
  indexEntry: boolean;
  sessionId?: string;
}

export interface DeepVerifyOutcome extends ShallowVerifyOutcome {
  ciphertextAuthentic: boolean;
  plaintextHashMatch: boolean | null;
  sizeMatch: boolean | null;
  plaintextSha256?: string;
  redactedSha256?: string;
  restoredSha256?: string;
}

export type VerifyOutcome = ShallowVerifyOutcome | DeepVerifyOutcome;

function assertPieceCid(pieceCid: string): string {
  const trimmed = pieceCid.trim();
  if (trimmed === '') throw new Error('pieceCid is required');
  return trimmed;
}

function downloadError(err: unknown, withCDN: boolean | undefined): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (withCDN === true) {
    return new Error(`${message} — retry without withCDN; FilBeam CDN egress setup is outside Phase 2`);
  }
  return new Error(message);
}

async function downloadBlob(
  synapse: SynapseLike,
  pieceCid: string,
  withCDN: boolean | undefined,
): Promise<Buffer> {
  try {
    return Buffer.from(await synapse.storage.download({ pieceCid, withCDN }));
  } catch (err) {
    throw downloadError(err, withCDN);
  }
}

function statusToOutcome(
  pieceCid: string,
  status: PieceStatusLike | null,
  pieceUrl: string,
  indexEntry: boolean,
  sessionId: string | undefined,
): ShallowVerifyOutcome {
  return {
    pieceCid,
    found: status !== null,
    dataSetLastProven: status?.dataSetLastProven ?? null,
    dataSetNextProofDue: status?.dataSetNextProofDue ?? null,
    ...(status?.isProofOverdue !== undefined ? { isProofOverdue: status.isProofOverdue } : {}),
    ...(status?.inChallengeWindow !== undefined ? { inChallengeWindow: status.inChallengeWindow } : {}),
    ...(status?.hoursUntilChallengeWindow !== undefined
      ? { hoursUntilChallengeWindow: status.hoursUntilChallengeWindow }
      : {}),
    retrievalUrl: status?.retrievalUrl ?? null,
    pieceUrl,
    ...(status?.pieceId !== undefined ? { pieceId: status.pieceId } : {}),
    indexEntry,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

function authFailureOutcome(shallow: ShallowVerifyOutcome): DeepVerifyOutcome {
  return {
    ...shallow,
    ciphertextAuthentic: false,
    plaintextHashMatch: shallow.indexEntry ? false : null,
    sizeMatch: shallow.indexEntry ? false : null,
  };
}

function gzipFailureOutcome(shallow: ShallowVerifyOutcome): DeepVerifyOutcome {
  return {
    ...shallow,
    ciphertextAuthentic: true,
    plaintextHashMatch: shallow.indexEntry ? false : null,
    sizeMatch: shallow.indexEntry ? false : null,
  };
}

function expectedRestoredSha256(entry: IndexEntry): string {
  return entry.schema === 2 ? entry.redactedSha256 : entry.plaintextSha256;
}

export async function verifySession(
  opts: VerifyOptions,
  deps: VerifyDeps = {},
): Promise<VerifyOutcome> {
  const pieceCid = assertPieceCid(opts.pieceCid);
  const dataDir = deps.dataDir ?? getDataDir();
  const entry = await findByPieceCid(pieceCid, { dataDir });
  const synapse = deps.synapse ?? getSynapse(getWalletConfig());
  const context = await synapse.storage.getDefaultContext();
  const status = await context.pieceStatus({ pieceCid });
  const shallow = statusToOutcome(
    pieceCid,
    status,
    context.getPieceUrl(pieceCid),
    entry !== undefined,
    entry?.sessionId,
  );

  if (opts.deep !== true) {
    return shallow;
  }

  const key = await loadKey(dataDir);
  const encrypted = await downloadBlob(synapse, pieceCid, opts.withCDN);
  let gzipped: Buffer;
  try {
    gzipped = decrypt(encrypted, key);
  } catch {
    return authFailureOutcome(shallow);
  }

  let raw: Buffer;
  try {
    raw = gunzipSync(gzipped);
  } catch {
    return gzipFailureOutcome(shallow);
  }

  const restoredSha256 = createHash('sha256').update(raw).digest('hex');
  return {
    ...shallow,
    ciphertextAuthentic: true,
    plaintextHashMatch: entry !== undefined ? restoredSha256 === expectedRestoredSha256(entry) : null,
    sizeMatch: entry !== undefined ? raw.length === entry.sizes.raw : null,
    plaintextSha256: entry?.plaintextSha256 ?? restoredSha256,
    ...(entry?.schema === 2 ? { redactedSha256: restoredSha256 } : {}),
    restoredSha256,
  };
}
