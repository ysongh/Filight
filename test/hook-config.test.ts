import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HOOK_CONFIG,
  HOOK_CONFIG_FILENAME,
  loadHookConfig,
  projectAllowed,
} from '../src/hook-config.js';

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-hook-config-test-'));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('loadHookConfig', () => {
  it('returns defaults when hook.json is missing', async () => {
    await expect(loadHookConfig({ dataDir: base })).resolves.toEqual(DEFAULT_HOOK_CONFIG);
  });

  it('returns defaults and warns when hook.json is malformed', async () => {
    const onWarn = vi.fn();
    await mkdir(base, { recursive: true });
    await writeFile(path.join(base, HOOK_CONFIG_FILENAME), '{bad json');

    await expect(loadHookConfig({ dataDir: base, onWarn })).resolves.toEqual(DEFAULT_HOOK_CONFIG);
    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });

  it('normalizes partial hook config values', async () => {
    await mkdir(base, { recursive: true });
    await writeFile(
      path.join(base, HOOK_CONFIG_FILENAME),
      JSON.stringify({ enabled: false, minBytes: 10.8, includeProjects: ['one'] }),
    );

    await expect(loadHookConfig({ dataDir: base })).resolves.toEqual({
      enabled: false,
      minBytes: 10,
      includeProjects: ['one'],
      excludeProjects: [],
    });
  });
});

describe('projectAllowed', () => {
  it('accepts every project when include/exclude lists are empty', () => {
    expect(projectAllowed('anything', DEFAULT_HOOK_CONFIG)).toBe(true);
  });

  it('rejects excluded projects before include matching', () => {
    expect(
      projectAllowed('blocked', {
        ...DEFAULT_HOOK_CONFIG,
        includeProjects: ['blocked'],
        excludeProjects: ['blocked'],
      }),
    ).toBe(false);
  });

  it('requires membership when includeProjects is non-empty', () => {
    expect(
      projectAllowed('other', {
        ...DEFAULT_HOOK_CONFIG,
        includeProjects: ['allowed'],
      }),
    ).toBe(false);
  });
});
