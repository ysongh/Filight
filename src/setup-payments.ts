/**
 * Human-run payments setup for filight (Calibration testnet only).
 *
 * This module is reachable only from explicit CLI commands (`filight setup`
 * or `npm run setup`). MCP tools must never import or call it.
 */
import { createInterface } from 'node:readline/promises';
import { Synapse, calibration } from '@filoz/synapse-sdk';
import { formatUnits, http, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getWalletConfig } from './config.js';

export interface SetupPaymentsDeps {
  print?: (message: string) => void;
}

function defaultPrint(message: string): void {
  process.stdout.write(`${message}\n`);
}

function usageError(message: string, print: (message: string) => void): never {
  print(`error: ${message}`);
  print('usage: filight setup --deposit <USDFC amount>');
  process.exit(1);
}

function parseDepositArg(argv: string[], print: (message: string) => void): string {
  const flag = argv.indexOf('--deposit');
  if (flag === -1) usageError('--deposit <USDFC> is required', print);
  const value = argv[flag + 1];
  if (value === undefined || value.startsWith('--')) {
    usageError('--deposit needs an amount, e.g. --deposit 2', print);
  }
  return value;
}

export async function runSetupPayments(
  argv: string[],
  deps: SetupPaymentsDeps = {},
): Promise<void> {
  const print = deps.print ?? defaultPrint;
  const depositArg = parseDepositArg(argv, print);

  // Throws if FILIGHT_PRIVATE_KEY is missing/malformed or FILIGHT_NETWORK != calibration.
  const cfg = getWalletConfig();
  if (cfg.network !== 'calibration') {
    throw new Error(`refusing to run payments setup on network "${cfg.network}"`);
  }

  const synapse = Synapse.create({
    account: privateKeyToAccount(cfg.privateKey),
    chain: calibration,
    ...(cfg.rpcUrl !== undefined ? { transport: http(cfg.rpcUrl) } : {}),
    source: 'filight',
    withCDN: false,
  });

  const decimals = synapse.payments.decimals();
  const amount = parseUnits(depositArg, decimals);
  if (amount <= 0n) usageError(`deposit amount must be positive, got "${depositArg}"`, print);

  const address = synapse.client.account.address;
  const [fil, usdfcWallet, deposited, approval] = await Promise.all([
    synapse.payments.walletBalance(),
    synapse.payments.walletBalance({ token: 'USDFC' }),
    synapse.payments.balance({ token: 'USDFC' }),
    synapse.payments.serviceApproval({ token: 'USDFC' }),
  ]);

  print(`address:           ${address}`);
  print(`network:           ${cfg.network}`);
  print(`FIL (gas):         ${formatUnits(fil, 18)}`);
  print(`USDFC in wallet:   ${formatUnits(usdfcWallet, decimals)}`);
  print(`USDFC deposited:   ${formatUnits(deposited, decimals)}`);
  print(`operator approved: ${approval.isApproved}`);
  print('');

  if (usdfcWallet < amount) {
    print(
      `error: wallet holds ${formatUnits(usdfcWallet, decimals)} USDFC but --deposit asks for ${depositArg}.`,
    );
    print('Get Calibration tFIL and USDFC via the faucets linked from https://synapse.filecoin.services/');
    process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `Deposit ${depositArg} USDFC into the payments contract and approve the Warm Storage operator? [y/N] `,
  );
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    print('aborted — nothing sent');
    return;
  }

  // Single permit-based tx; operator defaults to the Warm Storage service.
  const hash = await synapse.payments.depositWithPermitAndApproveOperator({ amount });
  print(`transaction: ${hash}`);

  const [depositedAfter, approvalAfter] = await Promise.all([
    synapse.payments.balance({ token: 'USDFC' }),
    synapse.payments.serviceApproval({ token: 'USDFC' }),
  ]);
  print(`USDFC deposited:   ${formatUnits(depositedAfter, decimals)}`);
  print(`operator approved: ${approvalAfter.isApproved}`);
}
