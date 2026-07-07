# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Filight (Claude Flight Recorder) — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Built in phases; **Phases 0–2 are complete** (stdio MCP scaffold, session discovery, encrypted archive to Synapse Warm Storage on Calibration, retrieval/verification with PDP status). Phases 3–4 (redaction + hash-chained index, SessionEnd hook + npm publish) are pending. Do not build ahead of the current phase without an explicit phase prompt.

## Commands

- `npm test` — run the vitest suite (fully offline; no test may construct a real Synapse client)
- `npx vitest run test/sessions.test.ts -t "sorts by mtime"` — run a single test by name
- `npm run build` — bundle with tsup to `dist/index.js` (ESM, shebang, executable)
- `npm run dev` — run the server directly from source via tsx
- `npm run setup -- --deposit <USDFC>` — human-run payments setup (deposit + operator approval, interactive confirm)
- `npx tsc --noEmit` — typecheck (tsup does not typecheck)

The server is registered with Claude Code as MCP server `filight`, launching `node /Users/yousonghou/Desktop/Filight/dist/index.js` — changes only take effect in Claude sessions after `npm run build`, and stdio tools are discovered at session start. Wallet tools need `FILIGHT_PRIVATE_KEY` in the registration's env block (`claude mcp add -e ...`).

## Hard constraints (from the project spec — do not violate)

- **stdout is sacred.** stdout carries MCP protocol JSON only. `console.log` is forbidden in `src/` and `scripts/`; server logging goes to stderr through `src/log.ts` (the standalone setup script may use `process.stdout.write` — it is never part of the MCP process).
- **No MCP tool may move funds. Ever.** Deposits/approvals live only in `scripts/setup-payments.ts`, run by a human. `session_archive` preflights balances read-only and fails with remediation text. `src/filecoin.ts`'s `SynapseLike` interface deliberately excludes all fund-moving methods — keep it that way. Remote-destructive and fund-moving SDK methods are excluded from SynapseLike by design; widening it requires a written amendment.
- **Read-only against `~/.claude`.** Never write, modify, delete, or lock anything under it. Filight's own writes go to `~/.filight` (override: `FILIGHT_DATA_DIR`) — dir 0700, key file 0600.
- **Opaque blobs.** Never parse or log the *contents* of `.jsonl` transcripts. Sole exception: the archive pipeline reads raw bytes to hash/gzip/encrypt them.
- **Calibration only.** `FILIGHT_NETWORK` other than `calibration` must hard-error (guards in `src/config.ts` and `src/filecoin.ts`).
- **Locked dependencies.** Runtime: `@modelcontextprotocol/sdk`, `zod`, `@filoz/synapse-sdk`, `viem`. Dev: `typescript`, `tsx`, `tsup`, `vitest`, `@types/node`. Adding anything else requires stopping and asking. `ethers` must not be installed (SDK v1 is viem-native). `dotenv` is permanently banned (v17+ writes to stdout and corrupts the stdio transport); config comes from real env vars only (`FILIGHT_*`).
- **Key material never appears** in tool output, logs, errors, or the index.
- **Tests never touch the real `~/.claude`, `~/.filight`, or the network** — `fs.mkdtemp` fixtures, `projectsDir`/`dataDir` injection, and the `synapse`/`setSynapseFactory` stubs.

## Architecture

Stdio-only MCP server (`StdioServerTransport`), TypeScript strict, ESM (`"type": "module"`, Node16 module resolution — local imports need `.js` extensions).

- `src/index.ts` — entry point: reads version from `package.json` via `new URL('../package.json', import.meta.url)`, connects the server to stdio.
- `src/server.ts` — registers the MCP tools (`ping`, `session_list`, `session_archive`, `archive_list`, `session_retrieve`, `session_verify`, `wallet_status`) with zod input schemas. Every handler is try/caught to an `isError: true` result — the process must never crash on a tool error, and must boot with zero `FILIGHT_*` vars set (wallet config is validated lazily). `jsonResult` stringifies with a bigint→string replacer.
- `src/sessions.ts` — `scanSessions()` (full mtime-desc scan) and `listSessions()` (filter + limit on top; `total` counts pre-limit, limit clamped 1–100). Missing dir/unreadable files → warn to stderr, never throw.
- `src/archive.ts` — `archiveSession()`: resolve exactly one of `latest|sessionId|path` → read bytes → sha256 → gzip → encrypt → size-guard vs `SIZE_CONSTANTS` → read-only payments preflight → upload → append `schema: 1` entry to `~/.filight/archives.jsonl` (duplicates allowed = snapshots). `dryRun` stops before upload and returns `getUploadCosts`. Test injection via the `ArchiveDeps` second parameter.
- `src/index-store.ts` — read-only JSONL index reader: corrupt lines warn to stderr and are skipped; listings are newest first; duplicate `pieceCid` lookups return the newest snapshot.
- `src/restore.ts` — `session_retrieve` pipeline: download → decrypt → gunzip → sha256/size checks when indexed → write temp → verify bytes → rename into `~/.filight/restored/` or an explicit absolute output path outside `~/.claude`.
- `src/verify.ts` — `session_verify`: shallow PDP/retrieval status from the default context; `deep: true` downloads/decrypts/gunzips/hashes in memory and reports integrity failures as data.
- `src/crypto.ts` — AES-256-GCM via `node:crypto`; blob layout `[12-byte nonce][ciphertext][16-byte tag]` (locked); `loadOrCreateKey` owns the 0700/0600 archive semantics, `loadKey` refuses missing keys for restore/verify, and both warn on loose key-file permissions.
- `src/filecoin.ts` — lazy memoized `getSynapse()` (viem account + `calibration` chain from the SDK root export; `Synapse.create` is synchronous), network guard, `setSynapseFactory()` test hook, least-privilege `SynapseLike` for upload/download/status only.
- `src/config.ts` — `getProjectsDir()` (`CLAUDE_PROJECTS_DIR` else `~/.claude/projects`), `getDataDir()` (`FILIGHT_DATA_DIR` else `~/.filight`), `getWalletConfig()` (lazy, validates key format + network).
- `src/log.ts` — stderr-only logger; the only sanctioned logging path in the server.
- `scripts/setup-payments.ts` — standalone CLI; builds its own full Synapse client (not `SynapseLike`) so fund-moving stays out of `src/`; single `depositWithPermitAndApproveOperator` tx after y/N confirm.

Synapse SDK v1 notes: everything needed (including `calibration`, `SIZE_CONSTANTS`, `formatUnits`) is re-exported from `@filoz/synapse-sdk` root; types under `node_modules/@filoz/synapse-sdk/dist/src/**/*.d.ts` are authoritative. `payments.walletBalance()` defaults to native FIL — pass `{ token: 'USDFC' }` explicitly. `payments.decimals()` is synchronous.

Project directory names under `~/.claude/projects` are lossy munges of absolute paths (e.g. `-Users-yousonghou-Desktop-Filight`) — never attempt to un-munge them; report them raw.
