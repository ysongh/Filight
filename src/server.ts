import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getProjectsDir } from './config.js';
import { listSessions } from './sessions.js';

const SERVER_NAME = 'filight';
const PHASE = 0;

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function jsonResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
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

  return server;
}
