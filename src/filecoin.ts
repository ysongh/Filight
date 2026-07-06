import { Synapse, calibration } from '@filoz/synapse-sdk';
import { http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { WalletConfig } from './config.js';

export interface ServiceApprovalStatus {
  isApproved: boolean;
  rateAllowance: bigint;
  lockupAllowance: bigint;
  rateUsage: bigint;
  lockupUsage: bigint;
  maxLockupPeriod: bigint;
}

export interface UploadOutcome {
  pieceCid: { toString(): string };
  size: number;
  requestedCopies: number;
  complete: boolean;
  copies: unknown[];
  failedAttempts: unknown[];
}

/**
 * The slice of the Synapse client filight's server uses — structural so tests
 * can stub it. Deliberately excludes every fund-moving method (deposit*,
 * approve*, withdraw, ...): those are reachable only from scripts/, never
 * from MCP tool code.
 */
export interface SynapseLike {
  client: { account: { address: string } };
  payments: {
    balance(options?: { token?: string }): Promise<bigint>;
    walletBalance(options?: { token?: string }): Promise<bigint>;
    decimals(): number;
    serviceApproval(options?: { token?: string }): Promise<ServiceApprovalStatus>;
  };
  storage: {
    upload(data: Uint8Array): Promise<UploadOutcome>;
    getUploadCosts(options: { dataSize: bigint }): Promise<unknown>;
  };
}

export type SynapseFactory = (cfg: WalletConfig) => SynapseLike;

function defaultFactory(cfg: WalletConfig): SynapseLike {
  return Synapse.create({
    account: privateKeyToAccount(cfg.privateKey),
    chain: calibration,
    ...(cfg.rpcUrl !== undefined ? { transport: http(cfg.rpcUrl) } : {}),
    source: 'filight',
    withCDN: false,
  });
}

let factory: SynapseFactory = defaultFactory;
let cached: SynapseLike | undefined;

/** Lazy, memoized Synapse init. Hard-refuses any network other than calibration. */
export function getSynapse(cfg: WalletConfig): SynapseLike {
  if (cfg.network !== 'calibration') {
    throw new Error(`refusing to initialize Synapse: network "${cfg.network}" is not calibration`);
  }
  cached ??= factory(cfg);
  return cached;
}

/** Test hook: replace the Synapse factory (undefined restores the default). Clears the cache. */
export function setSynapseFactory(f?: SynapseFactory): void {
  factory = f ?? defaultFactory;
  cached = undefined;
}
