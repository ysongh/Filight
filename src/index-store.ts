import { promises as fs } from 'node:fs';
import path from 'node:path';
import { INDEX_FILENAME, type IndexEntry } from './archive.js';
import { getDataDir } from './config.js';
import { logWarn } from './log.js';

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

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function isIndexEntry(value: unknown): value is IndexEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<IndexEntry>;
  const sizes = entry.sizes;
  return (
    entry.schema === 1 &&
    typeof entry.sessionId === 'string' &&
    typeof entry.sourcePath === 'string' &&
    typeof entry.pieceCid === 'string' &&
    typeof entry.plaintextSha256 === 'string' &&
    typeof sizes === 'object' &&
    sizes !== null &&
    typeof sizes.raw === 'number' &&
    typeof sizes.gzip === 'number' &&
    typeof sizes.encrypted === 'number' &&
    typeof entry.network === 'string' &&
    typeof entry.uploadComplete === 'boolean' &&
    typeof entry.copies === 'number' &&
    typeof entry.timestamp === 'string'
  );
}

export async function readIndex(opts: IndexReadOptions = {}): Promise<IndexEntry[]> {
  const dataDir = opts.dataDir ?? getDataDir();
  const onWarn = opts.onWarn ?? logWarn;
  const indexPath = path.join(dataDir, INDEX_FILENAME);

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
        throw new Error('not a schema-1 archive entry');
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
