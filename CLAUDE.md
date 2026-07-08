# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Filight (Claude Flight Recorder) — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Built in phases; **Phases 0–3 are complete** (stdio MCP scaffold, session discovery, encrypted archive to Synapse Warm Storage on Calibration, retrieval/verification with PDP status, default-on secret redaction, schema-2 prefix-hash-chained index, `index_verify`). Phase 4 (SessionEnd hook + npm publish) is pending. Do not build ahead of the current phase without an explicit phase prompt.

## Commands

- `npm test` — run the vitest suite (fully offline; no test may construct a real Synapse client)
- `npx vitest run test/sessions.test.ts -t "sorts by mtime"` — run a single test by name
- `npm run build` — bundle with tsup to `dist/index.js` (ESM, shebang, executable)
- `npm run dev` — run the server directly from source via tsx
- `npm run setup -- --deposit <USDFC>` — human-run payments setup (deposit + operator approval, interactive confirm)
- `npx tsx scripts/e2e-roundtrip.ts` — operator-run real Calibration archive/retrieve comparison against locally redacted bytes (requires `FILIGHT_PRIVATE_KEY`)
- `npx tsc --noEmit` — typecheck (tsup does not typecheck)

The server is registered with Claude Code as MCP server `filight`, launching `node /Users/{NAME}/Desktop/Filight/dist/index.js` — changes only take effect in Claude sessions after `npm run build`, and stdio tools are discovered at session start. Wallet tools need `FILIGHT_PRIVATE_KEY` in the registration's env block (`claude mcp add -e ...`).

## Hard constraints (from the project spec — do not violate)

- **stdout is sacred.** stdout carries MCP protocol JSON only. `console.log` is forbidden in `src/` and `scripts/`; server logging goes to stderr through `src/log.ts` (the standalone setup script may use `process.stdout.write` — it is never part of the MCP process).
- **No MCP tool may move funds. Ever.** Deposits/approvals live only in `scripts/setup-payments.ts`, run by a human. `session_archive` preflights balances read-only and fails with remediation text. `src/filecoin.ts`'s `SynapseLike` interface deliberately excludes all fund-moving methods — keep it that way. Remote-destructive and fund-moving SDK methods are excluded from SynapseLike by design; widening it requires a written amendment.
- **Read-only against `~/.claude`.** Never write, modify, delete, or lock anything under it. Filight's own writes go to `~/.filight` (override: `FILIGHT_DATA_DIR`) — dir 0700, key file 0600.
- **Opaque blobs.** Never parse or log the *contents* of `.jsonl` transcripts. Narrow exceptions: the archive pipeline reads raw bytes to hash/redact/gzip/encrypt them, and `src/redact.ts` may pattern-scan transcript content for secret shapes. Redaction must never log, return, or store matched values — only rule names, counts, and 12-hex truncated SHA-256s.
- **Calibration only.** `FILIGHT_NETWORK` other than `calibration` must hard-error (guards in `src/config.ts` and `src/filecoin.ts`).
- **Locked dependencies.** Runtime: `@modelcontextprotocol/sdk`, `zod`, `@filoz/synapse-sdk`, `viem`. Dev: `typescript`, `tsx`, `tsup`, `vitest`, `@types/node`. Adding anything else requires stopping and asking. `ethers` must not be installed (SDK v1 is viem-native). `dotenv` is permanently banned (v17+ writes to stdout and corrupts the stdio transport); config comes from real env vars only (`FILIGHT_*`).
- **Key material never appears** in tool output, logs, errors, or the index.
- **Tests never touch the real `~/.claude`, `~/.filight`, or the network** — `fs.mkdtemp` fixtures, `projectsDir`/`dataDir` injection, and the `synapse`/`setSynapseFactory` stubs.

## Architecture

Stdio-only MCP server (`StdioServerTransport`), TypeScript strict, ESM (`"type": "module"`, Node16 module resolution — local imports need `.js` extensions).

- `src/index.ts` — entry point: reads version from `package.json` via `new URL('../package.json', import.meta.url)`, connects the server to stdio.
- `src/server.ts` — registers the MCP tools (`ping`, `session_list`, `session_archive`, `archive_list`, `session_retrieve`, `session_verify`, `index_verify`, `wallet_status`) with zod input schemas. Every handler is try/caught to an `isError: true` result — the process must never crash on a tool error, and must boot with zero `FILIGHT_*` vars set (wallet config is validated lazily). `jsonResult` stringifies with a bigint→string replacer.
- `src/sessions.ts` — `scanSessions()` (full mtime-desc scan) and `listSessions()` (filter + limit on top; `total` counts pre-limit, limit clamped 1–100). Missing dir/unreadable files → warn to stderr, never throw.
- `src/archive.ts` — `archiveSession()`: resolve exactly one of `latest|sessionId|path` → read bytes → sha256(original) → redact by default (`redact: false` opts out) → sha256(sealed bytes) → gzip → encrypt → size-guard vs `SIZE_CONSTANTS` → read-only payments preflight → upload → append `schema: 2` entry to `~/.filight/archives.jsonl` (duplicates allowed = snapshots). `dryRun` stops before upload and returns `getUploadCosts` plus redaction counts. Test injection via the `ArchiveDeps` second parameter.
- `src/redact.ts` — rule table and deterministic replacement tokens `[FILIGHT-REDACTED:<rule>:<sha12>]`; returns redacted bytes, `{ rule, count }` summaries, and `{ rule, shortHash }` matches only. Bare 64-hex is deliberately not redacted because it collides with SHA-256 output; env-assignment is the backstop.
- `src/index-store.ts` — JSONL index reader plus schema-2 append/verification: corrupt lines warn to stderr and are skipped by normal reads; listings are newest first; duplicate `pieceCid` lookups return the newest snapshot. Appends use `~/.filight/index.lock` (`wx`, 30 s stale-steal warning) and `prevHash = sha256(all file bytes before this line)`. `verifyChain()` streams once with `hash.copy()` snapshots and returns `headHash = sha256(whole file)`.
- `src/restore.ts` — `session_retrieve` pipeline: download → decrypt → gunzip → sha256/size checks when indexed (schema 2 verifies `redactedSha256`, schema 1 verifies `plaintextSha256`) → write temp → verify bytes → rename into `~/.filight/restored/` or an explicit absolute output path outside `~/.claude`.
- `src/verify.ts` — `session_verify`: shallow PDP/retrieval status from the default context; `deep: true` downloads/decrypts/gunzips/hashes in memory and reports integrity failures as data (schema 2 compares restored bytes to `redactedSha256`).
- `src/crypto.ts` — AES-256-GCM via `node:crypto`; blob layout `[12-byte nonce][ciphertext][16-byte tag]` (locked); `loadOrCreateKey` owns the 0700/0600 archive semantics, `loadKey` refuses missing keys for restore/verify, and both warn on loose key-file permissions.
- `src/filecoin.ts` — lazy memoized `getSynapse()` (viem account + `calibration` chain from the SDK root export; `Synapse.create` is synchronous), network guard, `setSynapseFactory()` test hook, least-privilege `SynapseLike` for upload/download/status only.
- `src/config.ts` — `getProjectsDir()` (`CLAUDE_PROJECTS_DIR` else `~/.claude/projects`), `getDataDir()` (`FILIGHT_DATA_DIR` else `~/.filight`), `getWalletConfig()` (lazy, validates key format + network).
- `src/log.ts` — stderr-only logger; the only sanctioned logging path in the server.
- `scripts/setup-payments.ts` — standalone CLI; builds its own full Synapse client (not `SynapseLike`) so fund-moving stays out of `src/`; single `depositWithPermitAndApproveOperator` tx after y/N confirm.
- `scripts/e2e-roundtrip.ts` — operator-run real Calibration harness: archive latest session, retrieve it, locally recompute `redact(original)`, byte-compare restored bytes, and print evidence JSON including `redactionsApplied`.

Synapse SDK v1 notes: everything needed (including `calibration`, `SIZE_CONSTANTS`, `formatUnits`) is re-exported from `@filoz/synapse-sdk` root; types under `node_modules/@filoz/synapse-sdk/dist/src/**/*.d.ts` are authoritative. `payments.walletBalance()` defaults to native FIL — pass `{ token: 'USDFC' }` explicitly. `payments.decimals()` is synchronous.
