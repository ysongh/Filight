import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { dispatchCli } from './cli.js';
import { createServer } from './server.js';
import { logInfo } from './log.js';

// Resolves to the package root from both src/ (tsx dev) and dist/ (built).
const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

async function main(): Promise<void> {
  const code = await dispatchCli(process.argv.slice(2), {
    runMcp,
  });
  process.exitCode = code;
}

async function runMcp(): Promise<void> {
  const server = createServer(pkg.version);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logInfo(`v${pkg.version} listening on stdio`);
}

main().catch((err: unknown) => {
  process.stderr.write(`[filight] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
