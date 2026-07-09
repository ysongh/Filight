import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getDataDir } from './config.js';

export const HOOK_CONFIG_FILENAME = 'hook.json';
export const DEFAULT_HOOK_CONFIG: HookConfig = {
  enabled: true,
  minBytes: 2048,
  includeProjects: [],
  excludeProjects: [],
};

export interface HookConfig {
  enabled: boolean;
  minBytes: number;
  includeProjects: string[];
  excludeProjects: string[];
}

export interface HookConfigOptions {
  dataDir?: string;
  onWarn?: (message: string) => void;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function normalizeHookConfig(value: unknown): HookConfig {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_HOOK_CONFIG };
  const raw = value as Partial<HookConfig>;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_HOOK_CONFIG.enabled,
    minBytes:
      typeof raw.minBytes === 'number' && Number.isFinite(raw.minBytes) && raw.minBytes >= 0
        ? Math.trunc(raw.minBytes)
        : DEFAULT_HOOK_CONFIG.minBytes,
    includeProjects: isStringArray(raw.includeProjects) ? raw.includeProjects : [],
    excludeProjects: isStringArray(raw.excludeProjects) ? raw.excludeProjects : [],
  };
}

export async function loadHookConfig(opts: HookConfigOptions = {}): Promise<HookConfig> {
  const dataDir = opts.dataDir ?? getDataDir();
  const configPath = path.join(dataDir, HOOK_CONFIG_FILENAME);

  let text: string;
  try {
    text = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_HOOK_CONFIG };
    throw err;
  }

  try {
    return normalizeHookConfig(JSON.parse(text) as unknown);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.onWarn?.(`malformed ${configPath}; using hook defaults: ${message}`);
    return { ...DEFAULT_HOOK_CONFIG };
  }
}

export function projectAllowed(project: string, config: HookConfig): boolean {
  if (config.excludeProjects.includes(project)) return false;
  if (config.includeProjects.length > 0 && !config.includeProjects.includes(project)) return false;
  return true;
}
