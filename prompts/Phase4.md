# Filight — Phase 4: SessionEnd Auto-Archive Hook + npm Publish Prep (Final)

**AMENDMENTS — supersede prior specs where they conflict:**

1. **`~/.claude` write rule, scoped exception:** the human-invoked `filight install-hook` / `uninstall-hook` CLI may write **`~/.claude/settings.json`** (with a backup). Nothing — no MCP tool, no hook, no archive path — ever writes under **`~/.claude/projects/`**, and transcript files are never mutated. That invariant stands absolutely.
2. **Human-only actions extended:** `npm publish` joins `npm run setup` as operator-only. This agent prepares packaging and runs `npm publish --dry-run` + `npm pack`, then **STOPS**. It never runs `npm publish`. (Publishing is irreversible and needs credentials the agent must not touch.)
3. **Key provisioning for hooks:** the SessionEnd hook runs as a **separate process that does NOT inherit the MCP server's `-e` environment**. It sources `~/.filight/wallet.env` (0600) instead. `install-hook` writes that file from the currently-exported `FILIGHT_PRIVATE_KEY`. This is a deliberate, documented tradeoff (a second on-disk copy of a **testnet-only** key, same 0600/0700 protection as the existing `~/.filight/key`).

---

## Context

Phases 0–3 ✅: 8 MCP tools, 104 tests, real Calibration round-trip proven (`diff → IDENTICAL`, `pieceStatus` populated, `headHash d6ad1e9a…`), redaction live (a real run caught 23 secrets), hash-chained index verified against a tampered copy.

- **Phase 4 (this prompt, FINAL):** detached `SessionEnd` auto-archive hook, CLI subcommand dispatch (so `npx filight …` works), install/uninstall helpers, publish prep. No new runtime deps.

## Preconditions (check, then proceed or STOP)

- `git log --oneline` shows the Phase 3 commit `ece2395`; tree clean. Anything dirty → STOP.
- `npm test` → 104 green before writing a line.
- **KEY ROTATION ATTESTATION:** this phase assumes the Calibration wallet key was rotated per the Phase 3 closeout (the two legacy schema-1 pieces sealed unredacted plaintext of the *old* key). `install-hook` will persist whatever `FILIGHT_PRIVATE_KEY` is currently exported into `~/.filight/wallet.env` and the hook will then auto-archive with it on a cadence. **Export the NEW rotated key before running install-hook.** If rotation hasn't happened, do the build + tests, but flag in the report that the operator must rotate + re-provision before enabling the hook.

---

## The one hard design constraint: **detachment is mandatory**

The E2E measured archive latency at **~107 seconds** (upload-bound). `SessionEnd` cannot block, but a hook script that *waits* on a 107 s upload makes Claude Code hang on every exit — instant-uninstall UX. Therefore:

- The hook script extracts the transcript path, launches the archive **fully detached** (`setsid nohup … < /dev/null &`, all output → `~/.filight/hook.log`), and **returns in well under a second**. The archive completes in the background after the session is gone.
- No feedback loop exists: the detached archiver is a plain Node process (not a Claude Code session) and writes only under `~/.filight/`, never under `~/.claude/projects/`, so it creates no new transcripts.
- `SessionEnd` is best-effort: it won't fire on SIGKILL/hard crash. Accepted limitation — manual `session_archive` stays the guaranteed path. Document it.

## Locked decisions

1. **CLI subcommand dispatch** in `src/index.ts` (so the published bin is one file). `argv[2]`:
   - (none) → run MCP stdio server (current behavior).
   - `setup [--deposit N]` → the Phase-1 payments setup (human-only; refuses without confirm).
   - `install-hook` / `uninstall-hook` → below.
   - `verify-index [path]` → run the chain check as a CLI (handy without an MCP client).
   - plus flag `--archive-hook <transcript_path>` → the detached archive entrypoint below.
   Extract shared logic into `src/` modules that both the dev `scripts/*.ts` and this dispatcher import — do not duplicate pipeline code, and do not break `npm run setup`.
2. **`--archive-hook <path>` entrypoint** (`src/hook-archive.ts`): must NEVER throw out of the process and NEVER print to stdout in a way that matters (it's detached; everything goes to `~/.filight/hook.log` via the existing stderr logger pointed at the file, one line per run). Sequence:
   a. Load config + key (env, now populated by sourced `wallet.env`). No key → log `skip: no key`, exit 0.
   b. Read `~/.filight/hook.json` (below). If `enabled:false` → log + exit 0.
   c. Resolve session from `path` (reuse Phase-1 `{path}` selector). Missing/unreadable → log + exit 0.
   d. **Size floor:** raw bytes < `minBytes` → log `skip: below floor` + exit 0.
   e. **Project filter:** derive project from the transcript's parent dir name; if it matches `excludeProjects` (or `includeProjects` is non-empty and it's not listed) → log `skip: filtered` + exit 0.
   f. **Content dedup (cost guard):** compute `plaintextSha256`; if the newest index entry for this `sessionId` already has that hash → log `skip: unchanged` + exit 0. (Prevents burning USDFC re-archiving identical sessions on resume/re-end.)
   g. Else redact (default-on) → archive → append index (all existing pipeline) → log `archived <pieceCid>` + exit 0.
   Every branch exits 0. Any unexpected error is caught, logged, exit 0 — a broken archiver must never surface as a session error.
3. **`~/.filight/hook.json`** config, created by `install-hook` with defaults `{ "enabled": true, "minBytes": 2048, "includeProjects": [], "excludeProjects": [] }`. Empty `includeProjects` = all projects. Malformed file → treat as defaults, warn to log.
4. **`session-end-hook.sh`** (`scripts/session-end-hook.sh`, shipped in `dist`/package): `#!/usr/bin/env bash`, `set -euo pipefail`. Reads hook JSON from stdin; sources `~/.filight/wallet.env` if present (`set -a; . ; set +a`); extracts `transcript_path` **without assuming `jq`** (pipe the payload through `node -e` since Node is a hard dependency of this tool); if empty → `exit 0`; else `setsid nohup node "<ABS>/dist/index.js" --archive-hook "$TP" >> "$HOME/.filight/hook.log" 2>&1 < /dev/null &` then `exit 0`. Must not `wait`.
5. **`install-hook`** (`src/install-hook.ts`):
   - Requires `FILIGHT_PRIVATE_KEY` exported → writes `~/.filight/wallet.env` (`FILIGHT_PRIVATE_KEY=0x…`, mode 0600, dir 0700). If the var is unset, still install the settings hook but warn loudly that archiving will no-op until a key is provisioned. **Never echo the key value.**
   - Backs up `~/.claude/settings.json` → `settings.json.filight-bak` (timestamped), then **additively merges** a `SessionEnd` entry pointing at the absolute `session-end-hook.sh` path, `timeout: 10`. Must: create the file if absent; preserve every existing hook and setting; be **idempotent** (detect our entry by the hook script's absolute path and not double-add); never clobber sibling events.
   - Writes `~/.filight/hook.json` if absent.
   - Prints a summary: what was written, the settings.json path, how to disable (`filight uninstall-hook` or edit `hook.json`).
6. **`uninstall-hook`**: removes only our `SessionEnd` entry (matched by script path) from settings.json, restoring/leaving everything else intact; leaves `wallet.env`/`hook.json` in place but notes how to delete them. Idempotent.
7. **npm publish prep** (no publish):
   - `package.json`: `name` — run `npm view filight version` first; if the name is taken, use `@ysongh/filight` with `publishConfig.access = "public"` and report the choice. Add `description`, `keywords` (filecoin, mcp, claude-code, synapse, provenance, encryption), `repository`, `homepage`, `bugs`, `license: "MIT"`, `engines.node >= 20`, `files: ["dist", "README.md", "LICENSE"]`, `prepublishOnly: "npm test && npm run build"`.
   - Add `LICENSE` (MIT, author from the GitHub handle `ysongh`).
   - Ensure the bin shebang survives bundling; `tsup` must bundle the subcommand dispatch into `dist/index.js`.
   - `npm pack` → inspect the tarball listing: **assert `dist/` present; assert NO `wallet.env`, no `key`, no `.env`, no `~/.filight` contents, no `.git`, no test fixtures leak**. Paste the file list in the report.
   - `npm publish --dry-run` → paste output. **Do not publish.**
8. Version → **0.5.0** (operator may bump to 1.0.0 at publish time — note it), `ping.phase` → **4**, MCP tool count unchanged at 8 (the hook is not an MCP tool). No new runtime deps.

## Tasks

1. Subcommand dispatch + shared-logic extraction (locked #1). Keep `npm run setup` working via the extracted module.
2. `src/hook-archive.ts` (locked #2) + `~/.filight/hook.json` reader (locked #3).
3. `scripts/session-end-hook.sh` (locked #4), `chmod +x`, and make sure it's included in the published `files`/copied into `dist` on build.
4. `src/install-hook.ts` + `uninstall-hook` (locked #5–6). Settings-merge must be a pure, unit-tested function operating on a JSON object (inject the fs boundary so tests never touch the real `~/.claude/settings.json`).
5. Publish prep (locked #7): package.json, LICENSE, pack + dry-run inspection.
6. Tests (offline, stubbed Synapse, inject all fs/HOME boundaries — target ≥ 20 new, ≥ 124 total):
   - archive-hook: no-key→exit0-no-upload; below-floor skip; excluded-project skip; unchanged-hash skip (dedup); changed→archives once (stubbed upload called once, index appended); thrown error inside pipeline still exits 0.
   - settings merge: absent file → created with our hook; existing unrelated hooks preserved; re-run idempotent (no duplicate); uninstall removes only ours; malformed existing JSON handled without data loss (backup asserted).
   - hook.json: defaults on missing; malformed → defaults + warn.
   - path extraction: the `node -e` extractor returns the right path for valid JSON and empty string for garbage (unit-test the extractor logic).
   - dispatch: `verify-index` CLI path returns the chain result; unknown subcommand doesn't crash.
7. Finalize README + CLAUDE.md:
   - Quickstart via `npx` (register MCP server; `filight install-hook`).
   - Auto-archive section: how SessionEnd works, detachment, best-effort caveat, `hook.json` knobs, uninstall.
   - **Security section:** client-side AES-256-GCM, the redaction rule table + the bare-64hex limitation, the `wallet.env`/`~/.filight/key` on-disk-testnet-key tradeoff, "**Calibration testnet only — do not point a mainnet/value-bearing key at this**," and the plaintext-in-`~/.claude.json` note for `-e` registration.
   - **Evidence block** for the challenge submission: the real `pieceCid`, `diff → IDENTICAL`, `pieceStatus` with PDP timestamps, `redactionsApplied: 23`, `headHash d6ad1e9a…`.
   - Phase table 0–4 all ✅.
8. Build; if `dist` path unchanged, no MCP re-registration needed — but the operator must run `filight install-hook` (manual, key-dependent). Commit: `feat: phase 4 — sessionend auto-archive hook and publish prep`.

## Acceptance criteria

- [ ] ≥ 124 tests green offline; no real Synapse client; no test touches the real `~/.claude` or `~/.filight`.
- [ ] The hook script returns in < 1 s (the archive is detached); a broken/keyless archiver exits 0 and never surfaces a session error.
- [ ] Settings merge preserves all existing hooks, is idempotent, backs up before writing, and is a pure unit-tested function.
- [ ] `npm pack` listing contains `dist` + `README` + `LICENSE` and leaks **no** secret/env/fixture files (listing pasted in report).
- [ ] `npm publish --dry-run` succeeds; **`npm publish` NOT run.**
- [ ] Zero new runtime deps; zero `console.log` in `src/`; `SynapseLike` still excludes fund-moving + remote-destructive methods; the archive-hook key value never appears in any log or output.
- [ ] Nothing writes under `~/.claude/projects/`; only `install/uninstall-hook` touch `~/.claude/settings.json`, with backup.

## Manual verification (operator)

1. **Rotate first if not done.** Export the new key: `export FILIGHT_PRIVATE_KEY=0x…`.
2. `filight install-hook` → confirm it reports writing `wallet.env` (0600), backing up + merging `settings.json`, and creating `hook.json`. Check `ls -la ~/.filight` (0700 dir, 0600 wallet.env) and that your existing settings/hooks are intact.
3. Start a Claude Code session, do a little work, then **end it** (`/clear` or exit). Immediately: `tail -f ~/.filight/hook.log` → within ~2 min a `archived bafk…` line (or a skip reason). Session exit itself should have been instant.
4. `archive_list` (via MCP) → the auto-archived session appears with a fresh pieceCid.
5. **Dedup check:** resume that same session and end it again without changes → hook.log shows `skip: unchanged`, no new index entry, no USDFC spent.
6. `filight uninstall-hook` → SessionEnd entry gone from settings.json, everything else intact.
7. **Publish (operator, when ready):** `npm login`, bump to 1.0.0 if desired, `npm publish` (or `--access public` if scoped). Then `npx filight@latest` from a clean dir to confirm the published bin runs.

## STOP & REPORT

Same 8 sections, plus: the `npm pack` file listing verbatim, the `npm publish --dry-run` tail, the chosen package name (and why), and confirmation the hook script returns immediately (time it). Note the rotation-attestation status. This is the final phase — the report should read as a shippable-state summary.