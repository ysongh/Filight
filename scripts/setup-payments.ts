/**
 * Human-run payments setup for filight (Calibration testnet only).
 *
 * Usage: npm run setup -- --deposit <USDFC>
 */
import { runSetupPayments } from '../src/setup-payments.js';

runSetupPayments(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`[filight setup] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
