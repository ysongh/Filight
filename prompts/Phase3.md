# Filight — Phase 3: Secret Redaction + Hash-Chained Index

**AMENDMENTS — supersede prior specs where they conflict:**

1. **Builder/auditor protocol formalized:** the same agent may build and audit, but always in separate passes with separate prompts, fresh session each. This is a **build pass**.
2. **Opaque-blob rule, narrow amendment:** the redaction module (`src/redact.ts`) may pattern-scan transcript content for secret shapes. It must never log, return, or store matched values — only rule names, counts, and 12-hex truncated SHA-256s of matches. No other module reads content. Everything else in the opaque-blob rule stands.
3. **Index schema 2** introduced below. Schema 1 entries are never rewritten — history is not edited by a tamper-evidence tool.

---

## Context (do not build ahead)

Phases 0–2 ✅: 7 tools, 63 tests, real Calibration round-trip proven (`diff → IDENTICAL`, PDP status populated). Two schema-1 entries live in `~/.filight/archives.jsonl`.

- **Phase 3 (this prompt):** redaction pass (default-on), prefix-hash-chained index, `index_verify` tool, E2E harness (owed from the audit), closeout of two audit items.
- Phase 4: `SessionEnd` hook, README, npm publish.

## Preconditions

- `git log` shows the three known commits; working tree dirty **only** at `CLAUDE.md` (Task 0 handles it). Anything else dirty → STOP.
- `npm test` → 63 green before you write a line.

---

## Task 0 — Audit closeout (before any feature work)

**0a.** Run `grep -rn "deposit\|approveService\|approve(\|withdraw" src/` and paste **all** hits in the report with a one-line classification each (remediation string / field name / read-only call / other). If any hit is an actual fund-moving invocation reachable from MCP tools: STOP, report, build nothing.
**0b.** `git diff CLAUDE.md` — read the full diff. Confirm no key material or 64-hex strings present, then commit it alone: `docs: update CLAUDE.md conventions`. If anything resembling a secret appears in the diff: STOP and report.

## Locked decisions

1. **Prefix-hash chain.** Every schema-2 index entry carries `prevHash` = SHA-256 of **all file bytes preceding that line** (the entire file as it existed immediately before the append). Empty-file genesis is the well-known constant `sha256("") = e3b0c442…b855`. The two legacy schema-1 lines simply count as prefix bytes — no rewrite, no special anchor entry, and any tampering anywhere earlier in the file breaks every later `prevHash`. Verification streams the file once using `hash.copy()` snapshots (Node ≥ 13) — no O(n²) rehashing.
2. **Append critical section** guarded by a lockfile (`~/.filight/index.lock`, create-exclusive, 30 s stale-steal with stderr warning, unlink on release). Two concurrent archives must serialize, proven by test.
3. **Schema 2 entry** = schema-1 fields + `schema: 2`, `prevHash`, `plaintextSha256` (original bytes), `redactedSha256` (bytes actually sealed), `redactions: [{ rule, count }]`. When nothing matches or `redact: false`, the two hashes are equal and `redactions` is `[]` — entries stay self-describing.
4. **Redaction is default-on** in `session_archive`; opt-out via `redact: false` (param documented as fidelity-over-safety). Pipeline order: read → sha256(original) → **redact** → sha256(redacted) → gzip → encrypt → upload. Retrieval verifies against `redactedSha256` when present, `plaintextSha256` for legacy entries.
5. **Replacement token:** `[FILIGHT-REDACTED:<rule>:<sha256(match)[0:12]>]` — JSON-string-safe by construction (no quotes/backslashes), deterministic, and lets the owner later prove *which* secret was redacted without revealing it.
6. **Rule set v1** (each ships with a positive vector and a false-positive guard test):
   - `evm-private-key`: `0x[0-9a-fA-F]{64}`. **Bare 64-hex is deliberately NOT redacted** — it collides with SHA-256 hashes that legitimately fill transcripts (including filight's own output). Documented limitation; the env-assignment rule is the backstop.
   - `env-assignment`: names matching `(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)`-ish (`[A-Z0-9_]*` around them), then `=` or `:`, then a value ≥ 8 chars — **redact the value capture group only**, keep the name visible.
   - `aws-access-key-id`: `AKIA[0-9A-Z]{16}`
   - `github-token`: `gh[pousr]_[A-Za-z0-9]{36,255}`
   - `api-key-prefixes`: `sk-ant-[A-Za-z0-9-]{20,}`, `sk-[A-Za-z0-9_-]{20,}`, `sk_live_[A-Za-z0-9]{16,}`, `xox[baprs]-[A-Za-z0-9-]{10,}`
   - `jwt`: `eyJ…\.eyJ…\.[A-Za-z0-9_-]+`
   - `pem-block`: `-----BEGIN … PRIVATE KEY-----` through matching END, tolerant of `\n` escaped as `\\n` inside JSON strings (bounded lazy match, ≤ 10 000 chars).
7. **New tool `index_verify`** — input `{ path?: string }` (absolute; defaults to the real index; the param exists for tamper drills and tests). Walks the chain, returns `{ valid, entries, legacyEntries, firstInvalidLine?, headHash }` where `headHash` = SHA-256 of the whole file — the value you'd anchor externally someday (anchoring is out of scope; do not build it). Offline, read-only, no wallet.
8. Version → **0.4.0**, `ping.phase` → **3**, tool count → **8**. No new dependencies.

## Tasks

1. `src/redact.ts`: rule table, `redact(bytes) → { output, redactions, matches: [{rule, shortHash}] }` (shortHashes for the token; never the raw match). Unit-vector every rule both ways.
2. `src/index-store.ts`: schema-2 append with prefix-hash + lockfile; streaming `verifyChain(path)` with `hash.copy()`; legacy-prefix tolerance; corrupt-line handling stays.
3. Wire `session_archive`: redact-by-default, dual hashes, `redact` param; `dryRun` output now also includes the redaction scan summary (counts per rule — free preflight, no new tool).
4. Wire `session_retrieve`/`session_verify` deep: verify against `redactedSha256` ?? `plaintextSha256`.
5. `index_verify` tool in `src/server.ts` (+ bigint/date-safe JSON as before).
6. **E2E harness (owed):** `scripts/e2e-roundtrip.ts` per the audit-pass spec, now redaction-aware — it byte-compares restored output against a locally recomputed `redact(original)` and reports `redactionsApplied`; when the count is 0 that equals the original. Stubbed self-test in vitest; the real Calibration run needs `FILIGHT_PRIVATE_KEY` exported — if your shell lacks it, build + test it and hand the run to the operator.
7. Tests: target ≥ 25 new (rules ×2, token JSON-safety, group-only env redaction, chain append/verify, tamper cases — modified legacy byte, modified schema-2 line, deleted line, reordered lines — genesis constant, lockfile contention, dual-hash recording, `redact:false` path, legacy retrieval compat).
8. README + CLAUDE.md: redaction section (rules table, opt-out, the bare-64hex limitation), chain design paragraph, phase table 3 ✅.
9. Build; registration launch path unchanged (no re-add). Commits, in order: Task 0b's `docs:` commit, then `feat: phase 3 — secret redaction and hash-chained index`, then `test: add calibration e2e round-trip harness` if separate.

## Acceptance criteria

- [ ] ≥ 88 tests green offline; no real Synapse client in vitest.
- [ ] A tampered byte **anywhere** in a copied index — legacy region included — flips `index_verify` to `valid: false` with the right `firstInvalidLine`.
- [ ] Matched secret values appear nowhere in logs, tool output, index entries, or test snapshots — only rule names, counts, shortHashes.
- [ ] Two concurrent archive calls serialize (test proves lockfile).
- [ ] `redact: false` still records honest dual hashes; legacy entries still retrieve.
- [ ] Zero new deps; zero `console.log` in `src/`; SynapseLike unchanged.

## Manual verification (operator)

1. Fresh session → `/mcp` → 8 tools.
2. Export the key in a terminal, `npx tsx scripts/e2e-roundtrip.ts` → evidence JSON incl. `redactionsApplied`.
3. **The payoff demo:** `session_archive` (defaults) on the session where `FILIGHT_PRIVATE_KEY` was echoed during Phase-1 registration → `redactions` shows a nonzero count (evm-private-key or env-assignment). Filight catching *your own* leaked key is the security-story screenshot for the submission.
4. `session_retrieve` that piece → restored file contains `[FILIGHT-REDACTED:` tokens; the original under `~/.claude` is untouched.
5. `index_verify` → `valid: true`, `legacyEntries: 2`, note the `headHash`.
6. Tamper drill: `cp ~/.filight/archives.jsonl /tmp/tampered.jsonl`, flip one character in line 1, `index_verify {path:/tmp/tampered.jsonl}` → `valid: false`. Real index untouched.

## STOP & REPORT

Same 8 sections, plus: Task 0a's classified grep hits verbatim, the rules-hit table from manual step 3 (counts only), and the `headHash`. Expected Phase 4 blockers: none — hook + publish reuse everything here.