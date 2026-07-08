import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatUnits } from 'viem';
import { z } from 'zod';
import { archiveSession } from './archive.js';
import { getProjectsDir, getWalletConfig } from './config.js';
import { getSynapse } from './filecoin.js';
import { listEntries, verifyChain } from './index-store.js';
import { restoreSession } from './restore.js';
import { listSessions } from './sessions.js';
import { verifySession } from './verify.js';

const SERVER_NAME = 'filight';
const PHASE = 3;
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
        'Archive one Claude Code session transcript to Filecoin Warm Storage (Calibration testnet): secret redaction by default → gzip → AES-256-GCM encrypt → upload, then append to the local hash-chained archive index. Select exactly one of latest/sessionId/path. dryRun computes sizes, redaction counts, and a cost estimate without uploading. Never moves funds — if the wallet is not funded/approved it fails with remediation steps.',
      inputSchema: {
        latest: z.boolean().optional().describe('Archive the most recently modified session'),
        sessionId: z.string().optional().describe('Archive the session with this id (filename stem)'),
        path: z.string().optional().describe('Archive the .jsonl transcript at this absolute path'),
        dryRun: z
          .boolean()
          .optional()
          .describe('Stop before uploading; return sizes and estimated costs'),
        redact: z
          .boolean()
          .optional()
          .describe('Defaults true. Set false only when byte-for-byte fidelity is more important than safety.'),
      },
    },
    async ({ latest, sessionId, path, dryRun, redact }) => {
      try {
        return jsonResult(await archiveSession({ latest, sessionId, path, dryRun, redact }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'archive_list',
    {
      description:
        'List local archive index entries (metadata only, newest first). Reads ~/.filight/archives.jsonl; never reads transcript contents or touches the network.',
      inputSchema: {
        limit: z
          .number()
          .optional()
          .describe('Max archive entries to return (default 20, clamped to 1-100)'),
      },
    },
    async ({ limit }) => {
      try {
        return jsonResult(await listEntries({ limit }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_retrieve',
    {
      description:
        'Retrieve an archived encrypted blob by pieceCid, decrypt and gunzip locally, verify against the local index when present, then write the restored transcript to disk. Transcript contents are never returned in tool output. Requires FILIGHT_PRIVATE_KEY.',
      inputSchema: {
        pieceCid: z.string().min(1).describe('Piece CID to retrieve from Warm Storage'),
        output: z
          .string()
          .optional()
          .describe('Optional absolute output path. Refused under ~/.claude and refused if it already exists.'),
        withCDN: z
          .boolean()
          .optional()
          .describe('Try CDN retrieval. Defaults false; retry without this if CDN retrieval fails.'),
      },
    },
    async ({ pieceCid, output, withCDN }) => {
      try {
        return jsonResult(await restoreSession({ pieceCid, output, withCDN }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_verify',
    {
      description:
        'Verify archived piece status. Shallow mode reports PDP/retrieval status from the default storage context. deep=true also downloads, authenticates, decrypts, gunzips, and hashes in memory without writing files. Requires FILIGHT_PRIVATE_KEY.',
      inputSchema: {
        pieceCid: z.string().min(1).describe('Piece CID to verify'),
        deep: z
          .boolean()
          .optional()
          .describe('Download and perform local ciphertext/hash/size verification in memory'),
        withCDN: z
          .boolean()
          .optional()
          .describe('Use CDN retrieval for deep verification. Defaults false.'),
      },
    },
    async ({ pieceCid, deep, withCDN }) => {
      try {
        return jsonResult(await verifySession({ pieceCid, deep, withCDN }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'index_verify',
    {
      description:
        'Verify the local archive index prefix-hash chain without touching the wallet or network. Defaults to ~/.filight/archives.jsonl; path is for absolute-path tamper drills.',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Optional absolute path to an archive index copy for tamper drills'),
      },
    },
    async ({ path }) => {
      try {
        return jsonResult(await verifyChain({ path }));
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
