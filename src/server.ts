import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatUnits } from 'viem';
import { z } from 'zod';
import { archiveSession } from './archive.js';
import { getProjectsDir, getWalletConfig } from './config.js';
import { getSynapse } from './filecoin.js';
import { listSessions } from './sessions.js';

const SERVER_NAME = 'filight';
const PHASE = 1;
const FIL_DECIMALS = 18;

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function jsonResult(value: unknown): ToolResult {
  const text = JSON.stringify(
    value,
    (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
  return { content: [{ type: 'text', text }] };
}

function errorResult(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

export function createServer(version: string): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version });

  server.registerTool(
    'ping',
    {
      description:
        'Health check. Returns server name, version, phase, and the resolved Claude projects directory. Performs no filesystem scan.',
    },
    async () => {
      try {
        return jsonResult({
          server: SERVER_NAME,
          version,
          phase: PHASE,
          projectsDir: getProjectsDir(),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_list',
    {
      description:
        'List Claude Code session transcripts found under the projects directory (metadata only: id, project dir, path, size, mtime). Sorted by modification time, newest first.',
      inputSchema: {
        limit: z
          .number()
          .optional()
          .describe('Max sessions to return (default 20, clamped to 1-100)'),
        project: z
          .string()
          .optional()
          .describe('Case-insensitive substring filter on the project directory name'),
      },
    },
    async ({ limit, project }) => {
      try {
        return jsonResult(await listSessions({ limit, project }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_archive',
    {
      description:
        'Archive one Claude Code session transcript to Filecoin Warm Storage (Calibration testnet): gzip → AES-256-GCM encrypt → upload, then append to the local archive index. Select exactly one of latest/sessionId/path. dryRun computes sizes and a cost estimate without uploading. Never moves funds — if the wallet is not funded/approved it fails with remediation steps.',
      inputSchema: {
        latest: z.boolean().optional().describe('Archive the most recently modified session'),
        sessionId: z.string().optional().describe('Archive the session with this id (filename stem)'),
        path: z.string().optional().describe('Archive the .jsonl transcript at this absolute path'),
        dryRun: z
          .boolean()
          .optional()
          .describe('Stop before uploading; return sizes and estimated costs'),
      },
    },
    async ({ latest, sessionId, path, dryRun }) => {
      try {
        return jsonResult(await archiveSession({ latest, sessionId, path, dryRun }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'wallet_status',
    {
      description:
        'Read-only wallet overview: address, network, FIL balance, USDFC wallet balance, USDFC deposited in the payments contract, and Warm Storage operator approval. Requires FILIGHT_PRIVATE_KEY.',
    },
    async () => {
      try {
        const cfg = getWalletConfig();
        const synapse = getSynapse(cfg);
        const decimals = synapse.payments.decimals();
        const [fil, usdfcWallet, usdfcDeposited, approval] = await Promise.all([
          synapse.payments.walletBalance(),
          synapse.payments.walletBalance({ token: 'USDFC' }),
          synapse.payments.balance({ token: 'USDFC' }),
          synapse.payments.serviceApproval({ token: 'USDFC' }),
        ]);
        return jsonResult({
          address: synapse.client.account.address,
          network: cfg.network,
          filBalance: formatUnits(fil, FIL_DECIMALS),
          usdfcWalletBalance: formatUnits(usdfcWallet, decimals),
          usdfcDeposited: formatUnits(usdfcDeposited, decimals),
          serviceApproval: {
            isApproved: approval.isApproved,
            rateAllowance: formatUnits(approval.rateAllowance, decimals),
            lockupAllowance: formatUnits(approval.lockupAllowance, decimals),
            rateUsage: formatUnits(approval.rateUsage, decimals),
            lockupUsage: formatUnits(approval.lockupUsage, decimals),
            maxLockupPeriodEpochs: approval.maxLockupPeriod.toString(),
          },
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
