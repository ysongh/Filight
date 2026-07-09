import { installHook as defaultInstallHook, uninstallHook as defaultUninstallHook } from './install-hook.js';
import { runArchiveHook as defaultRunArchiveHook } from './hook-archive.js';
import { verifyChain as defaultVerifyChain } from './index-store.js';
import { runSetupPayments as defaultRunSetupPayments } from './setup-payments.js';

export interface CliDeps {
  runMcp: () => Promise<void>;
  runSetupPayments?: (argv: string[]) => Promise<void>;
  installHook?: () => Promise<unknown>;
  uninstallHook?: () => Promise<unknown>;
  runArchiveHook?: (path: string | undefined) => Promise<number>;
  verifyChain?: (opts: { path?: string }) => Promise<unknown>;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
}

function defaultStdout(message: string): void {
  process.stdout.write(message);
}

function defaultStderr(message: string): void {
  process.stderr.write(message);
}

function usage(): string {
  return [
    'usage:',
    '  filight                         # run MCP stdio server',
    '  filight setup --deposit <N>     # human-run payments setup',
    '  filight install-hook            # install SessionEnd auto-archive hook',
    '  filight uninstall-hook          # remove SessionEnd auto-archive hook',
    '  filight verify-index [path]     # verify archive index hash chain',
  ].join('\n');
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
}

export async function dispatchCli(argv: string[], deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? defaultStdout;
  const stderr = deps.stderr ?? defaultStderr;
  const [command, ...rest] = argv;

  if (command === undefined) {
    await deps.runMcp();
    return 0;
  }

  if (command === 'setup') {
    await (deps.runSetupPayments ?? defaultRunSetupPayments)(rest);
    return 0;
  }

  if (command === 'install-hook') {
    await (deps.installHook ?? defaultInstallHook)();
    return 0;
  }

  if (command === 'uninstall-hook') {
    await (deps.uninstallHook ?? defaultUninstallHook)();
    return 0;
  }

  if (command === 'verify-index') {
    const [path] = rest;
    const result = await (deps.verifyChain ?? defaultVerifyChain)(
      path !== undefined ? { path } : {},
    );
    stdout(`${JSON.stringify(result, jsonReplacer, 2)}\n`);
    return 0;
  }

  if (command === '--archive-hook') {
    return (deps.runArchiveHook ?? defaultRunArchiveHook)(rest[0]);
  }

  stderr(`unknown filight command: ${command}\n${usage()}\n`);
  return 1;
}
