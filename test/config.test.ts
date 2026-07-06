import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { getDataDir, getWalletConfig } from '../src/config.js';
import { getSynapse, setSynapseFactory } from '../src/filecoin.js';

const VALID_KEY = `0x${'ab'.repeat(32)}`;
const FILIGHT_VARS = ['FILIGHT_PRIVATE_KEY', 'FILIGHT_NETWORK', 'FILIGHT_RPC_URL', 'FILIGHT_DATA_DIR'];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(FILIGHT_VARS.map((k) => [k, process.env[k]]));
  for (const k of FILIGHT_VARS) delete process.env[k];
});

afterEach(() => {
  for (const k of FILIGHT_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setSynapseFactory(undefined);
});

describe('getDataDir', () => {
  it('defaults to ~/.filight', () => {
    expect(getDataDir()).toBe(path.join(os.homedir(), '.filight'));
  });

  it('honors FILIGHT_DATA_DIR', () => {
    process.env.FILIGHT_DATA_DIR = '/tmp/somewhere-else';
    expect(getDataDir()).toBe('/tmp/somewhere-else');
  });
});

describe('getWalletConfig', () => {
  it('fails with remediation when the key is missing', () => {
    expect(() => getWalletConfig()).toThrow(/FILIGHT_PRIVATE_KEY is not set.*claude mcp add/s);
  });

  it('rejects a malformed key without echoing it', () => {
    process.env.FILIGHT_PRIVATE_KEY = '0xnot-a-key';
    expect(() => getWalletConfig()).toThrow(/malformed/);
    try {
      getWalletConfig();
    } catch (err) {
      expect((err as Error).message).not.toContain('0xnot-a-key');
    }
  });

  it('defaults the network to calibration', () => {
    process.env.FILIGHT_PRIVATE_KEY = VALID_KEY;
    const cfg = getWalletConfig();
    expect(cfg.network).toBe('calibration');
    expect(cfg.privateKey).toBe(VALID_KEY);
    expect(cfg.rpcUrl).toBeUndefined();
  });

  it('hard-rejects any non-calibration network', () => {
    process.env.FILIGHT_PRIVATE_KEY = VALID_KEY;
    process.env.FILIGHT_NETWORK = 'mainnet';
    expect(() => getWalletConfig()).toThrow(/calibration-only/);
  });

  it('passes through FILIGHT_RPC_URL', () => {
    process.env.FILIGHT_PRIVATE_KEY = VALID_KEY;
    process.env.FILIGHT_RPC_URL = 'https://example.invalid/rpc';
    expect(getWalletConfig().rpcUrl).toBe('https://example.invalid/rpc');
  });
});

describe('getSynapse network guard', () => {
  it('refuses non-calibration networks before touching the factory', () => {
    const factory = vi.fn();
    setSynapseFactory(factory);
    expect(() =>
      getSynapse({ privateKey: VALID_KEY as `0x${string}`, network: 'mainnet' }),
    ).toThrow(/not calibration/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('memoizes the client across calls', () => {
    const instance = { fake: true };
    const factory = vi.fn(() => instance as never);
    setSynapseFactory(factory);
    const cfg = { privateKey: VALID_KEY as `0x${string}`, network: 'calibration' };
    expect(getSynapse(cfg)).toBe(instance);
    expect(getSynapse(cfg)).toBe(instance);
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
