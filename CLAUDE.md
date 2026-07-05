# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Filight (Claude Flight Recorder) — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Built in phases; **Phase 0 is complete** (stdio MCP scaffold + local session discovery). Phases 1–4 (archive to Synapse Warm Storage, retrieve/verify, redaction + hash-chained index, SessionEnd hook + npm publish) are pending. Do not build ahead of the current phase without an explicit phase prompt.

## Commands

- `npm test` — run the vitest suite
- `npx vitest run test/sessions.test.ts -t "sorts by mtime"` — run a single test by name
- `npm run build` — bundle with tsup to `dist/index.js` (ESM, shebang, executable)
- `npm run dev` — run the server directly from source via tsx
- `npx tsc --noEmit` — typecheck (tsup does not typecheck)

The server is registered with Claude Code as MCP server `filight`, launching `node /Users/yousonghou/Desktop/Filight/dist/index.js` — changes only take effect in Claude sessions after `npm run build`, and stdio tools are discovered at session start.

## Hard constraints (from the project spec — do not violate)

- **stdout is sacred.** stdout carries MCP protocol JSON only. `console.log` is forbidden anywhere in `src/`; all logging goes to stderr through `src/log.ts`.
- **Read-only against `~/.claude`.** Never write, modify, delete, or lock anything under it.
- **Opaque blobs.** Never open, read, or parse the *contents* of `.jsonl` transcripts — metadata only (filename, size, mtime).
- **Locked dependencies.** Runtime: `@modelcontextprotocol/sdk`, `zod`. Dev: `typescript`, `tsx`, `tsup`, `vitest`, `@types/node`. Adding anything else requires stopping and asking. `dotenv` is permanently banned (v17+ writes to stdout and corrupts the stdio transport); config comes from real env vars only.
- **Tests must never touch the real `~/.claude`** — use `fs.mkdtemp` fixtures and point the scanner at them via the `projectsDir` option or `CLAUDE_PROJECTS_DIR`.

## Architecture

Stdio-only MCP server (`StdioServerTransport`), TypeScript strict, ESM (`"type": "module"`, Node16 module resolution — local imports need `.js` extensions).

- `src/index.ts` — entry point: reads version from `package.json` via `new URL('../package.json', import.meta.url)` (resolves correctly from both `src/` under tsx and bundled `dist/`), connects the server to stdio.
- `src/server.ts` — registers the MCP tools (`ping`, `session_list`) with zod input schemas. Every tool handler is wrapped in try/catch and returns an `isError: true` result on failure — the server process must never crash on a tool error.
- `src/sessions.ts` — `listSessions()`: recursively scans the projects directory for `*.jsonl` files (layout: `<projectsDir>/<munged-project-dir>/<session-uuid>.jsonl`), stats each, filters by case-insensitive substring on the parent dir name, sorts mtime-descending. `total` counts matches before `limit` (default 20, clamped 1–100). Missing dir or unreadable files → warn to stderr and continue; never throw.
- `src/config.ts` — resolves the projects dir: `CLAUDE_PROJECTS_DIR` env var, else `~/.claude/projects`.
- `src/log.ts` — stderr-only logger; the only sanctioned logging path.

Project directory names under `~/.claude/projects` are lossy munges of absolute paths (e.g. `-Users-yousonghou-Desktop-Filight`) — never attempt to un-munge them; report them raw.
