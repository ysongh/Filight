import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { archiveSession, type ArchiveDeps, type ArchiveOutcome } from './archive.js';
import { getDataDir, getWalletConfig } from './config.js';
import { loadHookConfig, projectAllowed, type HookConfig } from './hook-config.js';
import { readIndex, type IndexEntry } from './index-store.js';

export interface HookArchiveDeps {
  dataDir?: string;
  walletAvailable?: () => boolean;
  loadConfig?: (dataDir: string, onWarn: (message: string) => void) => Promise<HookConfig>;
  readFile?: typeof fs.readFile;
  stat?: typeof fs.stat;
  readIndex?: typeof readIndex;
  archive?: (path: string, dataDir: string) => Promise<ArchiveOutcome>;
  archiveDeps?: ArchiveDeps;
  log?: (message: string) => void | Promise<void>;
}

function defaultLog(message: string): void {
  process.stderr.write(`[filight hook] ${new Date().toISOString()} ${message}\n`);
}

function defaultWalletAvailable(): boolean {
  if ((process.env.FILIGHT_PRIVATE_KEY?.trim() ?? '') === '') return false;
  getWalletConfig();
  return true;
}

function newestEntryForSession(entries: IndexEntry[], sessionId: string): IndexEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.sessionId === sessionId) return entry;
  }
  return undefined;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function logOutcome(deps: HookArchiveDeps, message: string): Promise<void> {
  await (deps.log ?? defaultLog)(message);
}

export async function runArchiveHook(
  transcriptPath: string | undefined,
  deps: HookArchiveDeps = {},
): Promise<number> {
  const dataDir = deps.dataDir ?? getDataDir();
  const readFile = deps.readFile ?? fs.readFile;
  const stat = deps.stat ?? fs.stat;
  const loadConfig =
    deps.loadConfig ??
    ((dir: string, onWarn: (message: string) => void) => loadHookConfig({ dataDir: dir, onWarn }));
  const readArchiveIndex = deps.readIndex ?? readIndex;
  const runArchive =
    deps.archive ??
    ((sourcePath: string, dir: string) =>
      archiveSession({ path: sourcePath }, { ...deps.archiveDeps, dataDir: dir }));
  const warnMessages: string[] = [];
  const withWarnings = (message: string) =>
    warnMessages.length > 0 ? `${message} warnings=${warnMessages.length}` : message;

  try {
    if (transcriptPath === undefined || transcriptPath.trim() === '') {
      await logOutcome(deps, 'skip: no transcript_path');
      return 0;
    }

    const walletAvailable = deps.walletAvailable ?? defaultWalletAvailable;
    if (!walletAvailable()) {
      await logOutcome(deps, 'skip: no key');
      return 0;
    }

    const config = await loadConfig(dataDir, (message) => warnMessages.push(message));
    if (!config.enabled) {
      await logOutcome(deps, withWarnings('skip: disabled'));
      return 0;
    }

    const sourcePath = path.resolve(transcriptPath);
    let stats;
    try {
      stats = await stat(sourcePath);
    } catch {
      await logOutcome(deps, withWarnings('skip: unreadable'));
      return 0;
    }
    if (!stats.isFile()) {
      await logOutcome(deps, withWarnings('skip: unreadable'));
      return 0;
    }
    if (stats.size < config.minBytes) {
      await logOutcome(deps, withWarnings(`skip: below floor (${stats.size} < ${config.minBytes})`));
      return 0;
    }

    const project = path.basename(path.dirname(sourcePath));
    if (!projectAllowed(project, config)) {
      await logOutcome(deps, withWarnings(`skip: filtered (${project})`));
      return 0;
    }

    const raw = Buffer.from(await readFile(sourcePath));
    const plaintextSha256 = sha256(raw);
    const sessionId = path.basename(sourcePath, '.jsonl');
    const newest = newestEntryForSession(await readArchiveIndex({ dataDir }), sessionId);
    if (newest?.plaintextSha256 === plaintextSha256) {
      await logOutcome(deps, withWarnings('skip: unchanged'));
      return 0;
    }

    const result = await runArchive(sourcePath, dataDir);
    await logOutcome(deps, withWarnings(`archived ${result.pieceCid ?? 'unknown'}`));
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logOutcome(deps, `error: ${message}`);
    return 0;
  }
}
