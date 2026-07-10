# Filight — Phase 2: Retrieve + Verify (Round-Trip Proof)

**AMENDMENTS — supersede prior specs where they conflict:**

1. **Spec erratum acknowledged:** Phase 1's "3 tools" was a miscount; 4 was correct. After this phase the count is **7**.
2. **Scope addition:** `archive_list` joins this phase (read-only index listing). Retrieval UX requires discovering pieceCids without `cat`-ing the index by hand.
3. **Least-privilege interface extended:** `SynapseLike` (the CLAUDE.md convention from Phase 1) grows only `storage.download`, `storage.getDefaultContext`, and a minimal `ContextLike` exposing `pieceStatus` + `getPieceUrl`. **Destructive remote operations (`deletePiece`, `terminate`, `terminateService`) and all fund-moving methods stay type-unreachable from MCP tools.**

---

## Context (do not build ahead)

Phase 0 ✅ scaffold + discovery. Phase 1 ✅ encrypted archive path (`session_archive`, `wallet_status`, setup script, 41 tests).

- **Phase 2 (this prompt):** `session_retrieve`, `session_verify`, `archive_list` — the round-trip, byte-equal proof of the whole premise.
- Phase 3: secret redaction + hash-chained index.
- Phase 4: `SessionEnd` hook, README, npm publish.

## Preconditions (check, then proceed or STOP)

- Working tree clean; `git log --oneline -2` shows the Phase 1 commit.
- `~/.filight/archives.jsonl` exists with ≥ 1 entry (proves Phase 1 manual steps ran: funded wallet + at least one real piece on Calibration). **If empty or missing, STOP and report** — the operator must complete Phase 1 manual verification steps 1–6 first; Phase 2's manual verification needs a real piece to pull.

---

## Locked decisions

1. **Zero new dependencies.** Everything ships with what's installed.
2. **Retrieve writes files; it never returns transcript content in tool output.** Transcripts can dwarf a context window, and opaque-blob discipline stands: filight moves bytes, it does not read them into a conversation.
3. **Restored files land in `~/.filight/restored/`** (dir 0700, created lazily), named `<sessionId>-<unix-ts>.jsonl`. Optional `output` param: absolute path only, **refused if inside `~/.claude`** (read-only rule stands), refused if the file already exists. No force flag in Phase 2.
4. **Write-verify-rename:** retrieve writes to a temp file in the same dir, verifies, then renames into place. Any verification failure → temp unlinked, tool returns `isError`. A corrupt or mismatched file must never be left on disk.
5. **Verify reports; retrieve enforces.** `session_verify` returns failure states as *data* (`ciphertextAuthentic: false`, etc.) — `isError` only for operational failures (network down, no key). `session_retrieve` treats any integrity failure as a hard error.
6. **Unknown pieceCid is allowed:** if a pieceCid isn't in the local index, retrieve/verify proceed with GCM-authentication as the only integrity layer and return `indexEntry: false` so the caller knows the sha256 cross-check was skipped.
7. **CDN retrieval out of scope:** `withCDN?: boolean` param exists on retrieve/deep-verify and passes through (default false). FilBeam egress setup is not Phase 2; if a CDN pull fails, the error should say to retry without `withCDN`.
8. Version → **0.3.0**, `ping.phase` → **2**.

## Verified Synapse SDK v1 API for this phase (from installed 1.0.1 types)

```ts
// Download (StorageManager)
await synapse.storage.download({ pieceCid, withCDN? })        // → Uint8Array

// Piece status lives on a StorageContext, not the manager:
const ctx = await synapse.storage.getDefaultContext()          // uploads used the default context in Phase 1
await ctx.pieceStatus({ pieceCid })                            // → PieceStatus | null
// PieceStatus: { dataSetLastProven: Date|null, dataSetNextProofDue: Date|null,
//                retrievalUrl: string|null, pieceId?: bigint,
//                inChallengeWindow?: boolean, hoursUntilChallengeWindow?: number,
//                isProofOverdue?: boolean }
ctx.getPieceUrl(pieceCid)                                      // → string (direct retrieval URL)
```

`pieceStatus` → `null` means the piece isn't in the default context's dataset — surface as `found: false`, not an exception. Dates and bigints go through the existing bigint-safe JSON path (Dates → ISO strings).

---

## Tasks

1. **Index reader** (`src/index-store.ts` or extend `archive.ts`): `readIndex()` (parse JSONL, skip corrupt lines with stderr warning), `findByPieceCid(cid)` (exact string match, newest entry wins), `listEntries({ limit })` (newest first).
2. **Retrieve pipeline** (`src/restore.ts`): resolve index entry (or `indexEntry: false`) → `storage.download` → `decrypt` (GCM failure = hard error: "ciphertext failed authentication — wrong key or tampered data") → gunzip → sha256 → if index entry exists, compare `plaintextSha256` and `sizes.raw` (mismatch = hard error) → write-verify-rename per locked decision #4. Returns `{ pieceCid, sessionId?, outputPath, bytesWritten, plaintextSha256, hashVerified: boolean, indexEntry: boolean, durationMs }`.
3. **Verify logic** (`src/verify.ts`):
   - Shallow (default): `getDefaultContext().pieceStatus({pieceCid})` → `{ found, dataSetLastProven, dataSetNextProofDue, isProofOverdue, inChallengeWindow, retrievalUrl, pieceUrl, indexEntry, sessionId? }`.
   - `deep: true`: everything shallow returns, plus download → decrypt → gunzip → sha256 in memory, **nothing written to disk** → `{ ciphertextAuthentic, plaintextHashMatch (null when no index entry), sizeMatch (null likewise), plaintextSha256 }`.
4. **MCP tools** (`src/server.ts`):
   - `archive_list` — input `{ limit?: number }` (default 20, clamp 1–100). Output: index entries, newest first, plus `total`.
   - `session_retrieve` — input `{ pieceCid: string, output?: string, withCDN?: boolean }`.
   - `session_verify` — input `{ pieceCid: string, deep?: boolean, withCDN?: boolean }`.
   - All wallet-dependent; clean `isError` remediation when `FILIGHT_PRIVATE_KEY` is unset. Server still boots bare.
5. **SynapseLike extension** (`src/filecoin.ts`): add the three members from amendment #3. Do not add `deletePiece`, `terminate`, `getPieces`, or any payments mutator. CLAUDE.md gets one line: *"Remote-destructive and fund-moving SDK methods are excluded from SynapseLike by design; widening it requires a written amendment."*
6. **Tests** (vitest, offline, stubbed Synapse — target ≥ 20 new):
   - Round-trip: stub download returns `encrypt(gzip(fixture))` → retrieve writes byte-equal file, `hashVerified: true`.
   - Tampered blob → retrieve hard-errors, no file left (assert temp cleaned); deep verify returns `ciphertextAuthentic: false` **without** `isError`.
   - Wrong key → same split behavior.
   - Index sha mismatch → retrieve hard-errors, temp unlinked.
   - Unknown pieceCid → proceeds, `indexEntry: false`, hash checks null/skipped.
   - Output path under `~/.claude` → refused; existing file → refused; default path lands in `restored/` with 0700 dir.
   - Shallow verify maps `pieceStatus: null` → `found: false`; Date/bigint serialization safe.
   - `archive_list` ordering, limit clamp, corrupt-line resilience.
7. **README:** phase table (2 ✅), short "Restore & verify" section with the two-command demo (see manual step 4).
8. **Build + verify registration** (`npm test && npm run build`; launch path unchanged so no re-add; `claude mcp list` still ✔).
9. **Commit:** `feat: phase 2 — retrieval and verification with pdp status`.

## Acceptance criteria

- [ ] All tests green offline; no real Synapse client constructed in vitest (factory-spy pattern from Phase 1).
- [ ] Zero new runtime deps; zero `console.log`; key material and transcript content never appear in tool output.
- [ ] Retrieve can never leave a partial/corrupt file (temp-rename proven by tamper test).
- [ ] `SynapseLike` still type-excludes fund-moving + remote-destructive methods (grep + tsc prove it).
- [ ] Server boots bare; 7 tools listed.

## Manual verification (operator)

1. New Claude Code session → `/mcp` → `filight` with 7 tools.
2. `archive_list` → your Phase 1 piece(s) with pieceCids.
3. `session_verify` (shallow) on a real pieceCid → `found: true` with `dataSetLastProven` / `dataSetNextProofDue` populated — screenshot this; it's the PDP provability story in one JSON blob.
4. **The money demo:** pick a *finished* session (not the live one — live transcripts grow between archive and diff). `session_archive` it, `session_retrieve` the returned pieceCid, then:
   ```
   diff ~/.claude/projects/<munged>/<id>.jsonl ~/.filight/restored/<id>-<ts>.jsonl && echo IDENTICAL
   ```
   Byte-equal through Filecoin and back. This line goes in the challenge submission.
5. `session_verify` with `deep: true` on the same piece → `ciphertextAuthentic: true`, `plaintextHashMatch: true`, `sizeMatch: true`.
6. Confirm `~/.filight/restored/` is 0700 and nothing was written under `~/.claude`.

## STOP & REPORT

Same 8 sections. Findings should flag any surprises in `pieceStatus` behavior on Calibration (e.g. `null` for freshly-uploaded pieces before the first proof epoch — if seen, report the observed lag). Expected Phase 3 blockers: none.