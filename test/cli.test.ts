import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dispatchCli } from '../src/cli.js';

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'filight-cli-test-'));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('dispatchCli', () => {
  it('runs the MCP server when no subcommand is provided', async () => {
    const runMcp = vi.fn(async () => {});

    await expect(dispatchCli([], { runMcp })).resolves.toBe(0);

    expect(runMcp).toHaveBeenCalledTimes(1);
  });

  it('prints verify-index JSON for an absolute path', async () => {
    const stdout: string[] = [];
    const indexPath = path.join(base, 'missing.jsonl');

    const code = await dispatchCli(['verify-index', indexPath], {
      runMcp: vi.fn(),
      stdout: (message) => stdout.push(message),
    });

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      valid: true,
      entries: 0,
      legacyEntries: 0,
    });
  });

  it('routes --archive-hook to the hidden hook archiver', async () => {
    const runArchiveHook = vi.fn(async () => 0);

    const code = await dispatchCli(['--archive-hook', '/tmp/session.jsonl'], {
      runMcp: vi.fn(),
      runArchiveHook,
    });

    expect(code).toBe(0);
    expect(runArchiveHook).toHaveBeenCalledWith('/tmp/session.jsonl');
  });

  it('returns a nonzero code for unknown commands without throwing', async () => {
    const stderr: string[] = [];

    const code = await dispatchCli(['wat'], {
      runMcp: vi.fn(),
      stderr: (message) => stderr.push(message),
    });

    expect(code).toBe(1);
    expect(stderr.join('')).toContain('unknown filight command');
  });
});
