# Claude Flight Recorder — Phase 0: Scaffold + Session Discovery

**Instruction precedence:** This written spec supersedes all prior verbal discussion. If anything in conversation history conflicts with this document, this document wins. Future amendments will appear at the top of later phase prompts with an explicit superseding note.

---

## Project context (do not build ahead)

Claude Flight Recorder is an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Phase map:

- **Phase 0 (this prompt):** TypeScript MCP scaffold + local session discovery. No Filecoin. No encryption.
- Phase 1: `session_archive` — gzip → encrypt → Synapse Warm Storage (Calibration testnet).
- Phase 2: `session_retrieve` + `session_verify` — round-trip, byte-equal verification, PDP status.
- Phase 3: Redaction pass + hash-chained local index.
- Phase 4: `SessionEnd` hook, README, npm publish.

Build **only Phase 0**. Stop at the checkpoint.

---

## Locked decisions

1. **Runtime:** Node 20+, TypeScript strict mode, ESM (`"type": "module"`). `engines.node >= 20`.
2. **Transport:** stdio only (`StdioServerTransport`).
3. **Dependencies (exact list — adding anything else requires stopping and asking):**
   - runtime: `@modelcontextprotocol/sdk`, `zod`
   - dev: `typescript`, `tsx`, `tsup`, `vitest`, `@types/node`
   - Do NOT install `@filoz/synapse-sdk`, `ethers`, or `dotenv` in Phase 0. Synapse lands in Phase 1. dotenv is banned permanently (v17+ writes to stdout and corrupts the MCP stdio transport; config comes from real env vars only).
4. **stdout is sacred.** stdout carries MCP protocol JSON only. `console.log` is forbidden anywhere in `src/`. All logging goes to stderr via `console.error` or a tiny stderr logger util.
5. **Read-only against `~/.claude`.** Never write, modify, delete, or lock anything under `~/.claude`. Phase 0 writes nothing outside the project directory — do not create `~/.claude-flight-recorder` yet (that's Phase 1).
6. **Opaque blobs.** Do not open, read, or parse the *contents* of any `.jsonl` transcript. Phase 0 touches metadata only: filename, size, mtime.
7. **No network calls, no telemetry.** Phase 0 runs fully offline.
8. **Naming:** directory + package name `claude-flight-recorder`, bin name `claude-flight-recorder`. (npm scope may change to `@ysongh/...` at publish time in Phase 4 — ignore for now.)

---

## Tasks

1. **Init repo.** `git init`, `.gitignore` (node_modules, dist, .env, coverage). `package.json` with `bin` → `dist/index.js`, scripts: `dev` (tsx src/index.ts), `build` (tsup), `test` (vitest run). `tsconfig.json` strict, ESM, bundler/node16 module resolution. `tsup.config.ts`: entry `src/index.ts`, format esm, shebang banner `#!/usr/bin/env node`, target node20.
2. **Verify session layout on this machine.** Before writing the scanner, `ls ~/.claude/projects/` and inspect one project dir's file listing (names only — do not cat file contents). Confirm the expected layout: `~/.claude/projects/<munged-project-dir>/<session-uuid>.jsonl`. If the layout differs, STOP and report before proceeding.
3. **Config module** (`src/config.ts`). Resolves `projectsDir`: env `CLAUDE_PROJECTS_DIR` if set, else `path.join(os.homedir(), '.claude', 'projects')`. No other config in Phase 0.
4. **Session scanner** (`src/sessions.ts`). Export `listSessions(opts: { limit?: number; project?: string })`:
   - Recursively scan `projectsDir`, collect files ending `.jsonl` only (ignore everything else).
   - For each: `sessionId` (filename stem), `projectDir` (raw parent dir name — no decoding/un-munging, it's lossy), `path` (absolute), `sizeBytes`, `modifiedAt` (ISO 8601 from mtime).
   - `project` filter: case-insensitive substring match on `projectDir`.
   - Sort mtime descending. `total` = match count before limit. `limit` default 20, clamp 1–100.
   - Missing/empty `projectsDir` → return `{ sessions: [], total: 0 }`, warn to stderr, do not throw.
   - Unreadable file (permissions) → skip it, warn to stderr, continue.
5. **MCP server** (`src/index.ts` + `src/server.ts`). `McpServer` + `StdioServerTransport` from `@modelcontextprotocol/sdk`. Register two tools with zod input schemas:
   - `ping` — input: none. Returns `{ server: "claude-flight-recorder", version: <from package.json>, phase: 0, projectsDir }`. Must be cheap: no filesystem scan.
   - `session_list` — input: `{ limit?: number, project?: string }`. Returns `{ total, sessions: [...] }` as JSON text content.
   - Wrap every tool handler in try/catch; on failure return an MCP error result (`isError: true`) with the message — the server process must never crash on a tool error.
6. **Tests** (`test/sessions.test.ts`, vitest). Build a fixture tree in `fs.mkdtemp` and point the scanner at it via `CLAUDE_PROJECTS_DIR` / direct param: two project dirs, three `.jsonl` files with distinct mtimes (set via `fs.utimes`), one `.txt` decoy. Assert: decoy excluded; mtime-desc ordering; `limit` respected with correct `total`; `project` substring filter; empty-dir → `{ sessions: [], total: 0 }`. No test may touch the real `~/.claude`.
7. **README stub.** One-paragraph description + phase status table (Phase 0 ✅, 1–4 pending). Full README is Phase 4.
8. **Build + register.** `npm run build`, confirm `dist/index.js` exists with shebang. Register user-scoped so it's available across all projects:
   ```
   claude mcp add -s user flight-recorder -- node <ABSOLUTE_PATH>/dist/index.js
   ```
   (Flags before the server name; `--` separates the launch command. Substitute the real absolute path.) Then `claude mcp list` to confirm it shows connected.
9. **Commit.** Single conventional commit: `feat: phase 0 — mcp scaffold with session discovery`.

---

## Acceptance criteria

- [ ] `npm test` green; tests never read the real `~/.claude`.
- [ ] `npm run build` emits executable `dist/index.js` (ESM, shebang).
- [ ] `claude mcp list` shows `flight-recorder` connected.
- [ ] Zero `console.log` in `src/` (grep proves it); logs go to stderr.
- [ ] No transcript contents were read; no writes outside the repo directory.
- [ ] Dependency list matches the locked list exactly.

## Manual verification (operator will do this — include exact steps in your report)

1. Start a **new** Claude Code session (stdio tools are discovered at session start).
2. `/mcp` → `flight-recorder` listed with 2 tools.
3. Ask Claude to call `ping` → returns name/version/projectsDir.
4. Ask Claude to list recent sessions → cross-check count and newest entries against `ls -lt ~/.claude/projects/*/`.
5. Confirm no new files/dirs appeared in `$HOME` outside the repo.

---

## STOP & REPORT

Do not begin Phase 1. Report with these sections:

1. **Summary** — what was built, in 3 lines max.
2. **File tree** — final repo layout.
3. **Session layout check** — what Task 2 found on this machine.
4. **Commands + outputs** — test run, build, `claude mcp list`.
5. **Versions** — exact versions of every dependency installed.
6. **Manual verification steps** — the 5 steps above with the real absolute path filled in.
7. **Deviations & decisions** — anything that diverged from this spec and why.
8. **Blockers / questions** — anything needed before Phase 1 (expected: Calibration testnet wallet key + USDFC setup).