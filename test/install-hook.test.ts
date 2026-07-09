import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOOK_CONFIG_FILENAME } from '../src/hook-config.js';
import {
  WALLET_ENV_FILENAME,
  installHook,
  mergeInstallHookSettings,
  mergeUninstallHookSettings,
  uninstallHook,
} from '../src/install-hook.js';

let base: string;
let homeDir: string;
let dataDir: string;
const HOOK_SCRIPT = '/tmp/filight/session-end-hook.sh';
const NOW = () => new Date('2026-07-09T04:00:00.000Z');

function fakeEnv(): NodeJS.ProcessEnv {
  return { FILIGHT_PRIVATE_KEY: `0x${'a'.repeat(64)}` };
}

async function readSettings(): Promise<any> {
  return JSON.parse(await readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8'));
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-install-hook-test-'));
  homeDir = path.join(base, 'home');
  dataDir = path.join(base, 'data');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('settings merge helpers', () => {
  it('adds a SessionEnd hook to absent settings', () => {
    const result = mergeInstallHookSettings({}, HOOK_SCRIPT);

    expect(result.changed).toBe(true);
    expect(result.settings).toMatchObject({
      hooks: {
        SessionEnd: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: HOOK_SCRIPT, timeout: 10 }],
          },
        ],
      },
    });
  });

  it('preserves unrelated hooks and is idempotent', () => {
    const existing = {
      theme: 'dark',
      hooks: {
        Stop: [{ matcher: '', hooks: [{ type: 'command', command: '/tmp/other.sh' }] }],
      },
    };
    const once = mergeInstallHookSettings(existing, HOOK_SCRIPT);
    const twice = mergeInstallHookSettings(once.settings, HOOK_SCRIPT);

    expect(twice.changed).toBe(false);
    expect((twice.settings.hooks as any).Stop).toEqual(existing.hooks.Stop);
    expect((twice.settings.hooks as any).SessionEnd).toHaveLength(1);
  });

  it('uninstall removes only the filight SessionEnd command', () => {
    const installed = mergeInstallHookSettings(
      {
        hooks: {
          SessionEnd: [
            { matcher: '', hooks: [{ type: 'command', command: '/tmp/keep.sh' }] },
          ],
          PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: '/tmp/pre.sh' }] }],
        },
      },
      HOOK_SCRIPT,
    );

    const removed = mergeUninstallHookSettings(installed.settings, HOOK_SCRIPT);

    expect(removed.removed).toBe(true);
    expect((removed.settings.hooks as any).SessionEnd).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: '/tmp/keep.sh' }] },
    ]);
    expect((removed.settings.hooks as any).PreToolUse).toHaveLength(1);
  });
});

describe('installHook', () => {
  it('creates settings, wallet.env, and hook.json with private permissions', async () => {
    const messages: string[] = [];
    const summary = await installHook({
      homeDir,
      dataDir,
      hookScriptPath: HOOK_SCRIPT,
      env: fakeEnv(),
      now: NOW,
      print: (message) => messages.push(message),
    });

    const settings = await readSettings();
    expect(settings.hooks.SessionEnd[0].hooks[0]).toMatchObject({
      command: HOOK_SCRIPT,
      timeout: 10,
    });
    expect(summary.walletEnvWritten).toBe(true);
    expect(await readFile(path.join(dataDir, WALLET_ENV_FILENAME), 'utf8')).toMatch(
      /^FILIGHT_PRIVATE_KEY=0x[a-f0-9]{64}\n$/,
    );
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(dataDir, WALLET_ENV_FILENAME))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path.join(dataDir, HOOK_CONFIG_FILENAME), 'utf8'))).toMatchObject({
      enabled: true,
      minBytes: 2048,
    });
    expect(messages.join('\n')).not.toContain(fakeEnv().FILIGHT_PRIVATE_KEY);
  });

  it('installs settings but warns when FILIGHT_PRIVATE_KEY is absent', async () => {
    const messages: string[] = [];
    const summary = await installHook({
      homeDir,
      dataDir,
      hookScriptPath: HOOK_SCRIPT,
      env: {},
      now: NOW,
      print: (message) => messages.push(message),
    });

    expect(summary.walletEnvWritten).toBe(false);
    expect(messages.join('\n')).toMatch(/warning: FILIGHT_PRIVATE_KEY is not exported/);
    expect(await readSettings()).toMatchObject({ hooks: { SessionEnd: expect.any(Array) } });
  });

  it('backs up malformed settings before replacing them', async () => {
    const settingsDir = path.join(homeDir, '.claude');
    await mkdir(settingsDir, { recursive: true });
    await writeFile(path.join(settingsDir, 'settings.json'), '{not json');

    const summary = await installHook({
      homeDir,
      dataDir,
      hookScriptPath: HOOK_SCRIPT,
      env: fakeEnv(),
      now: NOW,
      print: () => {},
    });

    expect(summary.backupPath).toBe(path.join(settingsDir, 'settings.json.filight-bak-20260709T040000Z'));
    await expect(readFile(summary.backupPath!, 'utf8')).resolves.toBe('{not json');
    expect(await readSettings()).toMatchObject({ hooks: { SessionEnd: expect.any(Array) } });
  });
});

describe('uninstallHook', () => {
  it('removes only the filight entry from settings.json', async () => {
    await installHook({
      homeDir,
      dataDir,
      hookScriptPath: HOOK_SCRIPT,
      env: fakeEnv(),
      now: NOW,
      print: () => {},
    });
    const settings = await readSettings();
    settings.hooks.SessionEnd.unshift({
      matcher: '',
      hooks: [{ type: 'command', command: '/tmp/keep.sh' }],
    });
    await writeFile(path.join(homeDir, '.claude', 'settings.json'), `${JSON.stringify(settings)}\n`);

    const summary = await uninstallHook({
      homeDir,
      hookScriptPath: HOOK_SCRIPT,
      now: NOW,
      print: () => {},
    });

    const after = await readSettings();
    expect(summary.removed).toBe(true);
    expect(after.hooks.SessionEnd).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: '/tmp/keep.sh' }] },
    ]);
  });
});
