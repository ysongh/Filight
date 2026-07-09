import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataDir } from './config.js';
import { DEFAULT_HOOK_CONFIG, HOOK_CONFIG_FILENAME } from './hook-config.js';

const PRIVATE_KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/;
export const WALLET_ENV_FILENAME = 'wallet.env';
export const HOOK_TIMEOUT_SECONDS = 10;

type JsonObject = Record<string, unknown>;

export interface HookInstallSummary {
  settingsPath: string;
  hookScriptPath: string;
  backupPath?: string;
  settingsChanged: boolean;
  walletEnvPath?: string;
  walletEnvWritten: boolean;
  hookConfigPath: string;
  hookConfigCreated: boolean;
  warnings: string[];
}

export interface HookUninstallSummary {
  settingsPath: string;
  hookScriptPath: string;
  backupPath?: string;
  settingsChanged: boolean;
  removed: boolean;
  notes: string[];
}

export interface HookCommand {
  type: 'command';
  command: string;
  timeout: number;
}

export interface HookMatcher {
  matcher: string;
  hooks: HookCommand[];
}

export interface HookMergeResult {
  settings: JsonObject;
  changed: boolean;
}

export interface HookRemoveResult extends HookMergeResult {
  removed: boolean;
}

export interface HookInstallOptions {
  homeDir?: string;
  dataDir?: string;
  hookScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  print?: (message: string) => void;
}

export interface HookUninstallOptions {
  homeDir?: string;
  hookScriptPath?: string;
  now?: () => Date;
  print?: (message: string) => void;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneSettings(settings: unknown): JsonObject {
  return isObject(settings) ? structuredClone(settings) : {};
}

function hookEntry(scriptPath: string): HookMatcher {
  return {
    matcher: '',
    hooks: [{ type: 'command', command: scriptPath, timeout: HOOK_TIMEOUT_SECONDS }],
  };
}

function commandMatches(value: unknown, scriptPath: string): boolean {
  return isObject(value) && value.command === scriptPath;
}

function sessionEndHasHook(entries: unknown[], scriptPath: string): boolean {
  return entries.some((entry) => {
    if (!isObject(entry) || !Array.isArray(entry.hooks)) return false;
    return entry.hooks.some((hook) => commandMatches(hook, scriptPath));
  });
}

export function mergeInstallHookSettings(settings: unknown, scriptPath: string): HookMergeResult {
  const next = cloneSettings(settings);
  const hooks = isObject(next.hooks) ? next.hooks : {};
  next.hooks = hooks;
  const sessionEnd = Array.isArray(hooks.SessionEnd) ? [...hooks.SessionEnd] : [];
  if (sessionEndHasHook(sessionEnd, scriptPath)) {
    hooks.SessionEnd = sessionEnd;
    return { settings: next, changed: false };
  }
  hooks.SessionEnd = [...sessionEnd, hookEntry(scriptPath)];
  return { settings: next, changed: true };
}

export function mergeUninstallHookSettings(settings: unknown, scriptPath: string): HookRemoveResult {
  const next = cloneSettings(settings);
  if (!isObject(next.hooks)) return { settings: next, changed: false, removed: false };
  const hooks = next.hooks;
  if (!Array.isArray(hooks.SessionEnd)) return { settings: next, changed: false, removed: false };

  let removed = false;
  const sessionEnd = hooks.SessionEnd
    .map((entry) => {
      if (!isObject(entry) || !Array.isArray(entry.hooks)) return entry;
      const filteredHooks = entry.hooks.filter((hook) => {
        const match = commandMatches(hook, scriptPath);
        removed ||= match;
        return !match;
      });
      return { ...entry, hooks: filteredHooks };
    })
    .filter((entry) => !isObject(entry) || !Array.isArray(entry.hooks) || entry.hooks.length > 0);

  if (!removed) return { settings: next, changed: false, removed: false };
  if (sessionEnd.length === 0) {
    delete hooks.SessionEnd;
  } else {
    hooks.SessionEnd = sessionEnd;
  }
  return { settings: next, changed: true, removed: true };
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function defaultHookScriptPath(): string {
  const here = fileURLToPath(import.meta.url);
  const dir = path.dirname(here);
  if (path.basename(dir) === 'dist') {
    return path.join(dir, 'session-end-hook.sh');
  }
  return path.resolve(dir, '..', 'scripts', 'session-end-hook.sh');
}

function settingsPathFor(homeDir: string): string {
  return path.join(homeDir, '.claude', 'settings.json');
}

function printSummary(print: (message: string) => void, lines: string[]): void {
  for (const line of lines) print(line);
}

async function readSettingsWithBackup(
  settingsPath: string,
  now: () => Date,
): Promise<{ settings: unknown; backupPath?: string; existed: boolean; malformed: boolean }> {
  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { settings: {}, existed: false, malformed: false };
    }
    throw err;
  }

  const backupPath = `${settingsPath}.filight-bak-${timestamp(now())}`;
  await fs.copyFile(settingsPath, backupPath);

  try {
    return { settings: JSON.parse(raw) as unknown, backupPath, existed: true, malformed: false };
  } catch {
    return { settings: {}, backupPath, existed: true, malformed: true };
  }
}

async function writeSettings(settingsPath: string, settings: unknown): Promise<void> {
  await fs.mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

async function writeWalletEnv(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): Promise<string | undefined> {
  const privateKey = env.FILIGHT_PRIVATE_KEY?.trim() ?? '';
  if (privateKey === '') {
    warnings.push('FILIGHT_PRIVATE_KEY is not exported; hook installed but auto-archive will skip until wallet.env is provisioned');
    return undefined;
  }
  if (!PRIVATE_KEY_PATTERN.test(privateKey)) {
    warnings.push('FILIGHT_PRIVATE_KEY is malformed; wallet.env was not written');
    return undefined;
  }

  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.chmod(dataDir, 0o700);
  const walletPath = path.join(dataDir, WALLET_ENV_FILENAME);
  await fs.writeFile(walletPath, `FILIGHT_PRIVATE_KEY=${privateKey}\n`, { mode: 0o600 });
  await fs.chmod(walletPath, 0o600);
  return walletPath;
}

async function ensureHookConfig(dataDir: string): Promise<{ path: string; created: boolean }> {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.chmod(dataDir, 0o700);
  const hookConfigPath = path.join(dataDir, HOOK_CONFIG_FILENAME);
  try {
    await fs.writeFile(hookConfigPath, `${JSON.stringify(DEFAULT_HOOK_CONFIG, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    return { path: hookConfigPath, created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return { path: hookConfigPath, created: false };
  }
}

export async function installHook(opts: HookInstallOptions = {}): Promise<HookInstallSummary> {
  const homeDir = opts.homeDir ?? os.homedir();
  const dataDir = opts.dataDir ?? getDataDir();
  const hookScriptPath = path.resolve(opts.hookScriptPath ?? defaultHookScriptPath());
  const settingsPath = settingsPathFor(homeDir);
  const now = opts.now ?? (() => new Date());
  const print = opts.print ?? ((message: string) => process.stdout.write(`${message}\n`));
  const warnings: string[] = [];

  const { settings, backupPath, malformed } = await readSettingsWithBackup(settingsPath, now);
  if (malformed) warnings.push('existing settings.json was malformed; backup preserved before replacing it');
  const merged = mergeInstallHookSettings(settings, hookScriptPath);
  if (merged.changed || malformed || backupPath === undefined) {
    await writeSettings(settingsPath, merged.settings);
  }

  const walletEnvPath = await writeWalletEnv(dataDir, opts.env ?? process.env, warnings);
  const hookConfig = await ensureHookConfig(dataDir);

  const summary: HookInstallSummary = {
    settingsPath,
    hookScriptPath,
    ...(backupPath !== undefined ? { backupPath } : {}),
    settingsChanged: merged.changed || malformed || backupPath === undefined,
    ...(walletEnvPath !== undefined ? { walletEnvPath } : {}),
    walletEnvWritten: walletEnvPath !== undefined,
    hookConfigPath: hookConfig.path,
    hookConfigCreated: hookConfig.created,
    warnings,
  };

  printSummary(print, [
    'filight hook installed',
    `settings: ${settingsPath}`,
    `hook: ${hookScriptPath}`,
    ...(backupPath !== undefined ? [`backup: ${backupPath}`] : []),
    walletEnvPath !== undefined
      ? `wallet env: ${walletEnvPath} (0600)`
      : 'wallet env: not written; export FILIGHT_PRIVATE_KEY and rerun install-hook before enabling auto-archive',
    hookConfig.created ? `hook config: ${hookConfig.path}` : `hook config: ${hookConfig.path} (already exists)`,
    'disable: filight uninstall-hook, or edit hook.json and set enabled=false',
    ...warnings.map((warning) => `warning: ${warning}`),
  ]);

  return summary;
}

export async function uninstallHook(opts: HookUninstallOptions = {}): Promise<HookUninstallSummary> {
  const homeDir = opts.homeDir ?? os.homedir();
  const hookScriptPath = path.resolve(opts.hookScriptPath ?? defaultHookScriptPath());
  const settingsPath = settingsPathFor(homeDir);
  const now = opts.now ?? (() => new Date());
  const print = opts.print ?? ((message: string) => process.stdout.write(`${message}\n`));
  const notes = [
    `left wallet.env and hook.json in place; delete ${path.join(getDataDir(), WALLET_ENV_FILENAME)} and ${path.join(getDataDir(), HOOK_CONFIG_FILENAME)} manually if desired`,
  ];

  const { settings, backupPath, existed, malformed } = await readSettingsWithBackup(settingsPath, now);
  let result: HookRemoveResult = { settings: {}, changed: false, removed: false };
  if (existed && !malformed) {
    result = mergeUninstallHookSettings(settings, hookScriptPath);
    if (result.changed) {
      await writeSettings(settingsPath, result.settings);
    }
  } else if (malformed) {
    notes.push('existing settings.json was malformed; backup preserved and file left unchanged');
  }

  const summary: HookUninstallSummary = {
    settingsPath,
    hookScriptPath,
    ...(backupPath !== undefined ? { backupPath } : {}),
    settingsChanged: result.changed,
    removed: result.removed,
    notes,
  };

  printSummary(print, [
    result.removed ? 'filight hook uninstalled' : 'filight hook was not installed',
    `settings: ${settingsPath}`,
    ...(backupPath !== undefined ? [`backup: ${backupPath}`] : []),
    ...notes,
  ]);

  return summary;
}
