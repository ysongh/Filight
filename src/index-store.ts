import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getDataDir } from './config.js';
import { logWarn } from './log.js';
import type { RedactionSummary } from './redact.js';

export const INDEX_FILENAME = 'archives.jsonl';
export const INDEX_LOCK_FILENAME = 'index.lock';
export const GENESIS_PREV_HASH = createHash('sha256').digest('hex');

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 25;
const HEX_64 = /^[0-9a-f]{64}$/;

export interface ArchiveSizes {
  raw: number;
  gzip: number;
  encrypted: number;
}

export interface Schema1IndexEntry {
  schema: 1;
  sessionId: string;
  sourcePath: string;
  pieceCid: string;
  plaintextSha256: string;
  sizes: ArchiveSizes;
  network: string;
  uploadComplete: boolean;
  copies: number;
  timestamp: string;
}

export interface Schema2IndexEntry extends Omit<Schema1IndexEntry, 'schema'> {
  schema: 2;
  prevHash: string;
  redactedSha256: string;
  redactions: RedactionSummary[];
}

export type IndexEntry = Schema1IndexEntry | Schema2IndexEntry;
export type Schema2IndexEntryDraft = Omit<Schema2IndexEntry, 'prevHash'>;

export interface IndexReadOptions {
  dataDir?: string;
  onWarn?: (message: string) => void;
}

export interface IndexListOptions extends IndexReadOptions {
  limit?: number;
}

export interface IndexListResult {
  total: number;
  entries: IndexEntry[];
}

export interface AppendIndexOptions {
  onWarn?: (message: string) => void;
  lockStaleMs?: number;
  lockRetryMs?: number;
}

export interface VerifyChainOptions {
  path?: string;
  dataDir?: string;
}

export interface VerifyChainResult {
  valid: boolean;
  entries: number;
  legacyEntries: number;
  firstInvalidLine?: number;
  headHash: string;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function isArchiveSizes(value: unknown): value is ArchiveSizes {
  const sizes = value as Partial<ArchiveSizes> | null;
  return (
    typeof sizes === 'object' &&
    sizes !== null &&
    typeof sizes.raw === 'number' &&
    typeof sizes.gzip === 'number' &&
    typeof sizes.encrypted === 'number'
  );
}

function hasSchema1Fields(value: unknown): value is Omit<Schema1IndexEntry, 'schema'> & {
  schema: 1 | 2;
} {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<Schema1IndexEntry>;
  return (
    (entry.schema === 1 || entry.schema === 2) &&
    typeof entry.sessionId === 'string' &&
    typeof entry.sourcePath === 'string' &&
    typeof entry.pieceCid === 'string' &&
    typeof entry.plaintextSha256 === 'string' &&
    HEX_64.test(entry.plaintextSha256) &&
    isArchiveSizes(entry.sizes) &&
    typeof entry.network === 'string' &&
    typeof entry.uploadComplete === 'boolean' &&
    typeof entry.copies === 'number' &&
    typeof entry.timestamp === 'string'
  );
}

function isRedactionSummary(value: unknown): value is RedactionSummary {
  if (typeof value !== 'object' || value === null) return false;
  const summary = value as Partial<RedactionSummary>;
  return typeof summary.rule === 'string' && typeof summary.count === 'number' && summary.count > 0;
}

function isIndexEntry(value: unknown): value is IndexEntry {
  if (!hasSchema1Fields(value)) return false;
  if (value.schema === 1) return true;

  const entry = value as Partial<Schema2IndexEntry>;
  return (
    typeof entry.prevHash === 'string' &&
    HEX_64.test(entry.prevHash) &&
    typeof entry.redactedSha256 === 'string' &&
    HEX_64.test(entry.redactedSha256) &&
    Array.isArray(entry.redactions) &&
    entry.redactions.every(isRedactionSummary)
  );
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function indexPathFor(dataDir: string): string {
  return path.join(dataDir, INDEX_FILENAME);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function acquireIndexLock(
  dataDir: string,
  opts: AppendIndexOptions,
): Promise<{ lockPath: string; release: () => Promise<void> }> {
  const lockPath = path.join(dataDir, INDEX_LOCK_FILENAME);
  const onWarn = opts.onWarn ?? logWarn;
  const staleMs = opts.lockStaleMs ?? LOCK_STALE_MS;
  const retryMs = opts.lockRetryMs ?? LOCK_RETRY_MS;

  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });

  for (;;) {
    try {
      await fs.writeFile(lockPath, `${process.pid} ${new Date().toISOString()}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      return {
        lockPath,
        release: async () => {
          await fs.unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err;
          });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    let stats;
    try {
      stats = await fs.stat(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }

    if (Date.now() - stats.mtimeMs > staleMs) {
      onWarn(`stealing stale archive index lock at ${lockPath}`);
      await fs.unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      continue;
    }

    await delay(retryMs);
  }
}

export async function appendIndexEntry(
  dataDir: string,
  draft: Schema2IndexEntryDraft,
  opts: AppendIndexOptions = {},
): Promise<Schema2IndexEntry> {
  const lock = await acquireIndexLock(dataDir, opts);
  try {
    const indexPath = indexPathFor(dataDir);
    let existing: Buffer;
    try {
      existing = await fs.readFile(indexPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      existing = Buffer.alloc(0);
    }

    const entry: Schema2IndexEntry = {
      ...draft,
      prevHash: sha256Hex(existing),
    };
    await fs.appendFile(indexPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  } finally {
    await lock.release();
  }
}

export async function readIndex(opts: IndexReadOptions = {}): Promise<IndexEntry[]> {
  const dataDir = opts.dataDir ?? getDataDir();
  const onWarn = opts.onWarn ?? logWarn;
  const indexPath = indexPathFor(dataDir);

  let text: string;
  try {
    text = await fs.readFile(indexPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const entries: IndexEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isIndexEntry(parsed)) {
        throw new Error('not a schema-1 or schema-2 archive entry');
      }
      entries.push(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onWarn(`skipping corrupt archive index line ${i + 1} in ${indexPath}: ${message}`);
    }
  }

  return entries;
}

export async function findByPieceCid(
  pieceCid: string,
  opts: IndexReadOptions = {},
): Promise<IndexEntry | undefined> {
  const entries = await readIndex(opts);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.pieceCid === pieceCid) return entry;
  }
  return undefined;
}

export async function listEntries(opts: IndexListOptions = {}): Promise<IndexListResult> {
  const entries = await readIndex(opts);
  return {
    total: entries.length,
    entries: [...entries].reverse().slice(0, clampLimit(opts.limit)),
  };
}

function verifyParsedLine(
  parsed: unknown,
  expectedPrevHash: string,
): { valid: boolean; legacy: boolean } {
  if (!isIndexEntry(parsed)) return { valid: false, legacy: false };
  if (parsed.schema === 1) return { valid: true, legacy: true };
  return { valid: parsed.prevHash === expectedPrevHash, legacy: false };
}

export async function verifyChain(opts: VerifyChainOptions = {}): Promise<VerifyChainResult> {
  const indexPath =
    opts.path !== undefined ? path.resolve(opts.path) : indexPathFor(opts.dataDir ?? getDataDir());
  if (opts.path !== undefined && !path.isAbsolute(opts.path)) {
    throw new Error('index_verify path must be absolute');
  }

  try {
    await fs.stat(indexPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { valid: true, entries: 0, legacyEntries: 0, headHash: GENESIS_PREV_HASH };
    }
    throw err;
  }

  const running = createHash('sha256');
  let lineStartHash: Hash = running.copy();
  let lineParts: Buffer[] = [];
  let lineNumber = 1;
  let entries = 0;
  let legacyEntries = 0;
  let firstInvalidLine: number | undefined;

  function markInvalid(line: number): void {
    firstInvalidLine ??= line;
  }

  function processLine(lineBytes: Buffer): void {
    const parseBytes =
      lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 13
        ? lineBytes.subarray(0, lineBytes.length - 1)
        : lineBytes;
    const line = parseBytes.toString('utf8').trim();
    if (line === '') return;

    const expectedPrevHash = lineStartHash.digest('hex');
    try {
      const parsed = JSON.parse(line) as unknown;
      const result = verifyParsedLine(parsed, expectedPrevHash);
      if (!result.valid) markInvalid(lineNumber);
      if (isIndexEntry(parsed)) {
        entries += 1;
        if (result.legacy) legacyEntries += 1;
      }
    } catch {
      markInvalid(lineNumber);
    }
  }

  function consumeLine(lineEnding: Buffer | undefined): void {
    const lineBytes = Buffer.concat(lineParts);
    processLine(lineBytes);
    running.update(lineBytes);
    if (lineEnding !== undefined) running.update(lineEnding);
    lineStartHash = running.copy();
    lineParts = [];
    lineNumber += 1;
  }

  for await (const chunk of createReadStream(indexPath)) {
    const bytes = Buffer.from(chunk);
    let start = 0;
    for (;;) {
      const newline = bytes.indexOf(10, start);
      if (newline === -1) break;
      lineParts.push(bytes.subarray(start, newline));
      consumeLine(bytes.subarray(newline, newline + 1));
      start = newline + 1;
    }
    if (start < bytes.length) {
      lineParts.push(bytes.subarray(start));
    }
  }

  if (lineParts.length > 0) {
    consumeLine(undefined);
  }

  return {
    valid: firstInvalidLine === undefined,
    entries,
    legacyEntries,
    ...(firstInvalidLine !== undefined ? { firstInvalidLine } : {}),
    headHash: running.digest('hex'),
  };
}
