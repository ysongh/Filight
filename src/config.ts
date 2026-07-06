import os from 'node:os';
import path from 'node:path';

/**
 * Directory containing Claude Code session transcripts, laid out as
 * `<projectsDir>/<munged-project-dir>/<session-uuid>.jsonl`.
 * Overridable via CLAUDE_PROJECTS_DIR.
 */
export function getProjectsDir(): string {
  const fromEnv = process.env.CLAUDE_PROJECTS_DIR;
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return fromEnv;
  }
  return path.join(os.homedir(), '.claude', 'projects');
}

/**
 * Filight's own data directory (encryption key, archive index).
 * Overridable via FILIGHT_DATA_DIR.
 */
export function getDataDir(): string {
  const fromEnv = process.env.FILIGHT_DATA_DIR;
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return fromEnv;
  }
  return path.join(os.homedir(), '.filight');
}

export interface WalletConfig {
  privateKey: `0x${string}`;
  /** Validated to be 'calibration'; typed as string so downstream runtime guards stay meaningful. */
  network: string;
  rpcUrl?: string;
}

const PRIVATE_KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export const KEY_REMEDIATION =
  'FILIGHT_PRIVATE_KEY is not set. Re-register the MCP server with a funded Calibration testnet key:\n' +
  '  claude mcp remove -s user filight\n' +
  '  claude mcp add -s user -e FILIGHT_PRIVATE_KEY=0x<TESTNET_KEY> filight -- node <ABSOLUTE_PATH>/dist/index.js\n' +
  'Use a throwaway key holding testnet funds only.';

/**
 * Wallet configuration, validated lazily — call only from wallet-dependent
 * code paths so the server still boots with no FILIGHT_* vars set.
 * Never include key material in errors or logs.
 */
export function getWalletConfig(): WalletConfig {
  const network = process.env.FILIGHT_NETWORK?.trim() ?? '';
  const resolvedNetwork = network === '' ? 'calibration' : network;
  if (resolvedNetwork !== 'calibration') {
    throw new Error(
      `FILIGHT_NETWORK="${resolvedNetwork}" is not supported: filight is calibration-only in this phase`,
    );
  }
  const privateKey = process.env.FILIGHT_PRIVATE_KEY?.trim() ?? '';
  if (privateKey === '') {
    throw new Error(KEY_REMEDIATION);
  }
  if (!PRIVATE_KEY_PATTERN.test(privateKey)) {
    throw new Error('FILIGHT_PRIVATE_KEY is malformed: expected a 0x-prefixed 64-hex-character private key');
  }
  const rpcUrl = process.env.FILIGHT_RPC_URL?.trim();
  return {
    privateKey: privateKey as `0x${string}`,
    network: resolvedNetwork,
    ...(rpcUrl !== undefined && rpcUrl !== '' ? { rpcUrl } : {}),
  };
}
