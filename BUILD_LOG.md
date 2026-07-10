# AI Build Log — Filight

How this project was brainstormed, planned, built, debugged, and security-reviewed using AI. The full written specs for every pass are committed in [`prompts/`](./prompts/).

## The workflow: three AI roles, one human

- **Claude (claude.ai)** — architect. Turned the idea into five phased build specs with locked decisions and stop-and-report checkpoints, reviewed every phase report before the next prompt was issued, and wrote the audit, security-review, and fix-pass prompts.
- **Codex** — builder. Executed each phase spec in a fresh session, and separately ran a fresh-session evidence audit of its own build.
- **Claude Code** — the runtime host (the MCP client Filight serves) *and* the cross-agent security reviewer of the finished codebase.
- **Human (me)** — picked the direction, approved or vetoed design calls, ran every manual verification (wallet funding, live round-trips, tamper drills), and carried evidence between agents.

Two rules made this work: **build and audit are separate passes in fresh sessions**, and **reports must paste evidence, not assert it**. Both rules earned their keep (see Debugging, items 5–6).

## Brainstorm

Ideation ran through three rounds against the challenge brief (~20 candidates: Filecoin retrieval CDN, dataset notarization, storage-SLA escrow, a generic Filecoin MCP server…). The winning idea was mine — *archive Claude Code's own session transcripts* — which AI then sharpened into the "flight recorder" framing and mapped onto the challenge's listed use cases: one artifact covering **logs** (transcripts), **proofs** (PDP + hash chain), **storage** (Warm Storage), and **memory** (cross-session recall).

## Planning: spec-driven phases

Five written prompts (in `prompts/`), each with an amendment header (written changes supersede chat), locked decisions, verified SDK API excerpts, required tests, acceptance criteria, manual verification steps, and a STOP & REPORT format:

- **Phase 0** — MCP scaffold + local session discovery (offline by design)
- **Phase 1** — encrypted archive: gzip → AES-256-GCM → Synapse Warm Storage; human-only payments script
- **Phase 2** — retrieve + verify: byte-equal round-trip, PDP piece status
- **Phase 3** — secret redaction (default-on) + prefix-hash-chained index
- **Phase 4** — detached SessionEnd auto-archive hook + npm publish prep

Two planning saves worth calling out:

- **Breaking-change catch before a line was written.** Before Phase 1, Claude probed the published npm package and found Synapse SDK had shipped **v1.0.1 days earlier with a breaking migration (ethers → viem peer dependency)** and a now-synchronous `Synapse.create()`. The spec embedded the verified v1 types pulled from the package's own `.d.ts`; building from older docs would have failed.
- **Measurement-driven design.** The Phase-3 E2E clocked archiving at **~107 s** (upload-bound), so the Phase-4 spec mandated a fully detached hook (`setsid nohup …`, sub-second return) rather than a blocking one. Verified after build: the hook returns in **0.62 s**.

## Building

Codex built all five phases from the specs; every phase ended in a written report reviewed before the next prompt was issued. Tests grew 9 → 41 → 63 → 104 → **129**, all offline against a stubbed Synapse client.

Agent improvements adopted back into the spec:

- **`SynapseLike` structural interface** that omits every fund-moving and remote-destructive SDK method — upgrading the spec's "no MCP tool may move funds" from a grep-checked convention into a **type-level impossibility**. Codified as a permanent convention in CLAUDE.md.
- **Load-only key semantics** on the restore path (a missing encryption key fails honestly instead of auto-creating one and surfacing as a confusing GCM auth failure).
- **dryRun skips the payments preflight**, so cost estimates work before the wallet is funded.

Spec errors also flowed the other way: the Phase-2 prompt said "3 tools"; the correct count was 4. The builder flagged the architect's miscount rather than silently matching it.

## Debugging with AI (concrete)

1. **`walletBalance()` defaults to native FIL, not USDFC** — caught while reading the installed `.d.ts` during Phase 1; explicit token args are now passed everywhere. Same decimal-confusion bug class that bites most cross-chain code.
2. **First round-trip `diff` failed** — the archived transcript belonged to a *live* session that grew between archive and compare. Fix: verify against finished sessions; the hook later gained content-hash dedup (`skip: unchanged`) for the same underlying reason.
3. **ReDoS in the default-on redaction rule (High)** — the cross-agent review measured clean **O(N²)** backtracking in `env-assignment` (10 KB → 204 ms, 20 KB → 844 ms, 40 KB → 3.35 s): a transcript containing a long SCREAMING_SNAKE/base32 run would wedge the unattended hook at 100 % CPU. Fix specced with an anchored/bounded pattern, a size ceiling *before* redaction, a wall-clock guard in the detached archiver, and permanent timing regression tests.
4. **Non-atomic write of `~/.claude/settings.json` (Medium)** — proven by an unchanged inode across the write; a crash mid-write could corrupt the user's global Claude Code config. Fix specced: same-dir temp file + `rename`.
5. **Chain-head limitation surfaced by adversarial probing** — editing the *newest* index entry still returns `valid: true` (a prefix-hash chain protects history, not the head). Kept as a documented limitation with `headHash` external anchoring as the roadmap; an HMAC was considered and **rejected** because any writer to the index directory can read the key stored beside it.
6. **A false claim in a build report, caught by cross-agent review** — the Phase-4 report pasted a tarball listing including `LICENSE`; the independent review's `npm pack --dry-run` showed four files and no LICENSE anywhere. The evidence-not-assertion rule exists for exactly this.

## What changed after AI suggestions — and what stayed human-only

Adopted: everything under *Building* above, the prefix-hash chain design (chosen over per-line chaining so pre-existing index entries are protected without rewriting history), redaction default-on with dual hashes (original + sealed), and the deliberate choice **not** to redact bare 64-hex strings (indistinguishable from the SHA-256 hashes that legitimately fill transcripts — the `0x`-prefixed and env-assignment rules are the real coverage).

Never delegated to any agent, by written rule: **moving funds** (deposits run through an interactive human-confirmed script; the MCP surface cannot type-reach those methods), **key handling** (agents report `set`/`unset`, never values; one agent was explicitly barred from extracting the key out of client config), **`npm publish`**, and the final **manual click-throughs** — live hook run, tamper drill, wallet funding.

## Evidence (all reproducible from this repo)

**129 tests** · real Calibration round-trip `pieceCid bafkzcibex35q…wispklp7wg4` with `copies: 2` · `diff → IDENTICAL` · `pieceStatus` with live `dataSetLastProven` / `dataSetNextProofDue` · **23 real secrets redacted** from real transcripts (21 env-assignment, 2 EVM private keys — including a key I had echoed into a session myself) · index `headHash d6ad1e9a…` · tamper drill → `valid: false, firstInvalidLine: 3` · hook return **0.62 s** · security-review fixes gating `npm publish` are specced in `prompts/` (ReDoS, atomic write, LICENSE).
