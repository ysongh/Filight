import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getProjectsDir } from './config.js';
import { logWarn } from './log.js';

export interface SessionInfo {
  /** Filename stem, e.g. the session UUID. */
  sessionId: string;
  /** Raw parent directory name (munged project path — munging is lossy, kept as-is). */
  projectDir: string;
  /** Absolute path to the .jsonl transcript. */
  path: string;
  sizeBytes: number;
  /** ISO 8601 timestamp from file mtime. */
  modifiedAt: string;
}

export interface ListSessionsOptions {
  limit?: number;
  project?: string;
  /** Override the scan root (used by tests); defaults to config resolution. */
  projectsDir?: string;
}

export interface ListSessionsResult {
  /** Match count before `limit` is applied. */
  total: number;
  sessions: SessionInfo[];
}

const DEFAULT_LIMIT = 20;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || Number.isNaN(limit)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.floor(limit)));
}

async function collectJsonlFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    logWarn(`cannot read directory ${dir}: ${(err as Error).message}`);
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsonlFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Every *.jsonl session under projectsDir, sorted mtime-descending.
 * Missing/unreadable dir → [] with a stderr warning; never throws.
 */
export async function scanSessions(projectsDir: string): Promise<SessionInfo[]> {
  let rootExists = false;
  try {
    rootExists = (await fs.stat(projectsDir)).isDirectory();
  } catch {
    rootExists = false;
  }
  if (!rootExists) {
    logWarn(`projects directory not found: ${projectsDir}`);
    return [];
  }

  const files = await collectJsonlFiles(projectsDir);

  const sessions: SessionInfo[] = [];
  for (const filePath of files) {
    let stats;
    try {
      stats = await fs.stat(filePath);
    } catch (err) {
      logWarn(`skipping unreadable file ${filePath}: ${(err as Error).message}`);
      continue;
    }
    sessions.push({
      sessionId: path.basename(filePath, '.jsonl'),
      projectDir: path.basename(path.dirname(filePath)),
      path: filePath,
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
    });
  }

  sessions.sort(
    (a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path),
  );

  return sessions;
}

export async function listSessions(opts: ListSessionsOptions = {}): Promise<ListSessionsResult> {
  const projectsDir = opts.projectsDir ?? getProjectsDir();
  const limit = clampLimit(opts.limit);

  const sessions = await scanSessions(projectsDir);

  const projectFilter = opts.project?.toLowerCase();
  const matched =
    projectFilter === undefined
      ? sessions
      : sessions.filter((s) => s.projectDir.toLowerCase().includes(projectFilter));

  if (matched.length === 0) {
    logWarn(`no sessions found under ${projectsDir}`);
  }

  return { total: matched.length, sessions: matched.slice(0, limit) };
}
