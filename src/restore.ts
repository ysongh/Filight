import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { getDataDir, getWalletConfig } from './config.js';
import { decrypt, loadKey } from './crypto.js';
import { getSynapse, type SynapseLike } from './filecoin.js';
import { findByPieceCid, type IndexEntry } from './index-store.js';

const RESTORED_DIRNAME = 'restored';
const AUTH_FAILURE = 'ciphertext failed authentication — wrong key or tampered data';

export interface RestoreOptions {
  pieceCid: string;
  output?: string;
  withCDN?: boolean;
}

export interface RestoreDeps {
  dataDir?: string;
  synapse?: SynapseLike;
  claudeDir?: string;
  now?: () => Date;
}

export interface RestoreOutcome {
  pieceCid: string;
  sessionId?: string;
  outputPath: string;
  bytesWritten: number;
  plaintextSha256: string;
  redactedSha256?: string;
  restoredSha256: string;
  hashVerified: boolean;
  indexEntry: boolean;
  durationMs: number;
}

function assertPieceCid(pieceCid: string): string {
  const trimmed = pieceCid.trim();
  if (trimmed === '') throw new Error('pieceCid is required');
  return trimmed;
}

function isInsideOrEqual(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative));
}

async function assertOutputDoesNotExist(outputPath: string): Promise<void> {
  try {
    await fs.stat(outputPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  throw new Error(`output file already exists: ${outputPath}`);
}

async function resolveOutputPath(
  opts: RestoreOptions,
  dataDir: string,
  sessionId: string | undefined,
  deps: RestoreDeps,
): Promise<{ outputPath: string; privateDir: string | undefined }> {
  const claudeDir = deps.claudeDir ?? path.join(os.homedir(), '.claude');

  if (opts.output !== undefined) {
    if (!path.isAbsolute(opts.output)) {
      throw new Error('output must be an absolute path');
    }
    const outputPath = path.resolve(opts.output);
    if (isInsideOrEqual(outputPath, claudeDir)) {
      throw new Error(`refusing to write restored transcript under read-only Claude directory: ${claudeDir}`);
    }
    await assertOutputDoesNotExist(outputPath);
    return { outputPath, privateDir: undefined };
  }

  const now = deps.now ?? (() => new Date());
  const unixTs = Math.floor(now().getTime() / 1000);
  const safeSessionId = sessionId ?? 'unknown';
  const restoredDir = path.resolve(dataDir, RESTORED_DIRNAME);
  const outputPath = path.join(restoredDir, `${safeSessionId}-${unixTs}.jsonl`);
  await assertOutputDoesNotExist(outputPath);
  return { outputPath, privateDir: restoredDir };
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

function decryptBlob(blob: Buffer, key: Buffer): Buffer {
  try {
    return decrypt(blob, key);
  } catch {
    throw new Error(AUTH_FAILURE);
  }
}

function gunzipBlob(blob: Buffer): Buffer {
  try {
    return gunzipSync(blob);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`decrypted payload failed gzip decompression: ${message}`);
  }
}

function expectedRestoredSha256(entry: IndexEntry): string {
  return entry.schema === 2 ? entry.redactedSha256 : entry.plaintextSha256;
}

function restoredHashLabel(entry: IndexEntry): string {
  return entry.schema === 2 ? 'redacted' : 'plaintext';
}

async function writeVerifiedFile(
  outputPath: string,
  data: Buffer,
  privateDir: string | undefined,
): Promise<void> {
  const dir = path.dirname(outputPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (privateDir !== undefined) {
    await fs.chmod(privateDir, 0o700);
  }

  await assertOutputDoesNotExist(outputPath);
  const tempPath = path.join(
    dir,
    `.${path.basename(outputPath)}.filight-${process.pid}-${Date.now()}.tmp`,
  );

  try {
    await fs.writeFile(tempPath, data, { mode: 0o600, flag: 'wx' });
    const reread = await fs.readFile(tempPath);
    if (!reread.equals(data)) {
      throw new Error('write verification failed: temp file bytes differ from restored transcript');
    }
    await assertOutputDoesNotExist(outputPath);
    await fs.rename(tempPath, outputPath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

export async function restoreSession(
  opts: RestoreOptions,
  deps: RestoreDeps = {},
): Promise<RestoreOutcome> {
  const started = Date.now();
  const pieceCid = assertPieceCid(opts.pieceCid);
  const dataDir = deps.dataDir ?? getDataDir();
  const entry = await findByPieceCid(pieceCid, { dataDir });
  const { outputPath, privateDir } = await resolveOutputPath(opts, dataDir, entry?.sessionId, deps);
  const key = await loadKey(dataDir);
  const synapse = deps.synapse ?? getSynapse(getWalletConfig());

  const encrypted = await downloadBlob(synapse, pieceCid, opts.withCDN);
  const gzipped = decryptBlob(encrypted, key);
  const raw = gunzipBlob(gzipped);
  const restoredSha256 = createHash('sha256').update(raw).digest('hex');

  if (entry !== undefined && restoredSha256 !== expectedRestoredSha256(entry)) {
    const label = restoredHashLabel(entry);
    throw new Error(
      `${label} hash mismatch for ${pieceCid}: expected ${expectedRestoredSha256(entry)}, got ${restoredSha256}`,
    );
  }
  if (entry !== undefined && raw.length !== entry.sizes.raw) {
    throw new Error(
      `plaintext size mismatch for ${pieceCid}: expected ${entry.sizes.raw} bytes, got ${raw.length}`,
    );
  }

  await writeVerifiedFile(outputPath, raw, privateDir);

  return {
    pieceCid,
    ...(entry !== undefined ? { sessionId: entry.sessionId } : {}),
    outputPath,
    bytesWritten: raw.length,
    plaintextSha256: entry?.plaintextSha256 ?? restoredSha256,
    ...(entry?.schema === 2 ? { redactedSha256: restoredSha256 } : {}),
    restoredSha256,
    hashVerified: entry !== undefined,
    indexEntry: entry !== undefined,
    durationMs: Date.now() - started,
  };
}
