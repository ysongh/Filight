# Filight — Phase 1: Encrypted Archive to Filecoin Warm Storage

**AMENDMENTS — these supersede all prior specs and discussion:**

1. **Rename (supersedes Phase 0 locked decision #8):** project/package/bin/MCP name is `filight` everywhere. "Flight recorder for Claude Code" is the tagline, not an identifier.
2. **Data dir:** `~/.filight` (not `~/.claude-flight-recorder`). Env override: `FILIGHT_DATA_DIR`.
3. **Env prefix:** all config uses `FILIGHT_*`.
4. **Synapse SDK v1 (supersedes any ethers-era assumptions):** `@filoz/synapse-sdk@^1.0.1` uses **viem as a peer dependency**. `ethers` must not be installed. The v1 API surface is verified below — trust it over older blog posts or 0.x examples.

---

## Context (do not build ahead)

Phase 0 ✅ shipped: stdio MCP server `filight` with `ping` + `session_list`, metadata-only session discovery, 9 green tests, registered user-scoped.

- **Phase 1 (this prompt):** `session_archive` (gzip → AES-256-GCM → Warm Storage upload), `wallet_status`, local archive index, human-run payments setup script.
- Phase 2: `session_retrieve` + `session_verify` (round-trip, byte-equal, PDP status).
- Phase 3: secret redaction pass + hash-chained index.
- Phase 4: `SessionEnd` hook, README, npm publish.

## Preconditions (check, then proceed or STOP)

- Working tree clean at the Phase 0 commit (`feat: phase 0 — mcp scaffold with session discovery`). If uncommitted changes exist, STOP and report.
- `claude mcp list` shows `filight` connected.
- Env vars (`FILIGHT_PRIVATE_KEY` etc.) may be absent right now — build everything anyway; funded-wallet steps happen in manual verification.

---

## Locked decisions

1. **Dependencies added (exact — anything else requires stopping to ask):** runtime `@filoz/synapse-sdk@^1.0.1`, `viem` (peer). No `ethers`. `dotenv` remains permanently banned (writes to stdout, corrupts MCP stdio). Config from real env vars only.
2. **No MCP tool may move funds. Ever.** Deposits/approvals happen only in `scripts/setup-payments.ts`, run by a human. `session_archive` preflights balances and fails with exact remediation text if funding is insufficient — it never deposits, approves, or signs payment transactions itself. (Uploads that consume existing deposit/allowance are fine; creating or enlarging them is not.)
3. **Calibration only.** `FILIGHT_NETWORK` defaults to `calibration`; any other value → hard error at Synapse init. Mainnet support is not a Phase 1+ goal until explicitly amended.
4. **Encryption:** AES-256-GCM via `node:crypto` only. Key: 32 random bytes, hex-encoded, at `~/.filight/key`, file mode 0600, dir mode 0700, created lazily on first archive. If an existing key file has group/other permission bits, warn to stderr. Key material never appears in tool output, logs, errors, or the index.
5. **Blob layout (self-contained, locked):** `[12-byte nonce][ciphertext][16-byte GCM auth tag]`. Pipeline: raw JSONL bytes → sha256 (recorded) → gzip → encrypt → upload. Decrypt (Phase 2) needs only pieceCid + local key.
6. **Index:** append-only JSONL at `~/.filight/archives.jsonl`, one entry per successful upload, `schema: 1`. Fields: `schema, sessionId, sourcePath, pieceCid, plaintextSha256, sizes {raw, gzip, encrypted}, network, uploadComplete, copies, timestamp`. Duplicates allowed (re-archiving = new snapshot). Hash chaining upgrades this in Phase 3 — do not build it now.
7. **stdout stays sacred**; stderr-only logging; server must still boot and serve `ping`/`session_list` when `FILIGHT_PRIVATE_KEY` is unset — wallet-dependent tools return a clean `isError` result with remediation, never crash the process.
8. **Opaque blobs still apply** with one narrow exception: the archive pipeline reads raw bytes to hash/compress/encrypt them. It must never parse, interpret, or log transcript *content*.
9. **Testnet key handling:** the throwaway Calibration key is passed at registration via `claude mcp add -e`. This lands in `~/.claude.json` in plaintext — acceptable for a testnet throwaway, forbidden for anything holding real value. Note this in the README stub.

## Verified Synapse SDK v1 API (from published 1.0.1 types — use this, not memory)

```ts
import { Synapse } from '@filoz/synapse-sdk'
import { calibration } from '@filoz/synapse-core/chains'   // transitive dep; default RPC = https://api.calibration.node.glif.io/rpc/v1
import { privateKeyToAccount } from 'viem/accounts'

// create() is SYNCHRONOUS in v1 and viem-native:
const synapse = Synapse.create({
  account: privateKeyToAccount(cfg.privateKey),  // viem Account
  chain: calibration,                            // omit transport to use chain default; FILIGHT_RPC_URL overrides via custom transport
  source: 'filight',                             // required: string | null
  withCDN: false,
})

// Storage
await synapse.storage.upload(data, opts?)        // → { pieceCid, size, requestedCopies, complete, copies[], failedAttempts[] }
await synapse.storage.download({ pieceCid })     // → Uint8Array   (Phase 2)
await synapse.storage.getUploadCosts({ ... })    // cost estimate — use for dryRun

// Payments (read-only ones used by wallet_status)
synapse.payments.walletBalance({ token? })       // USDFC in wallet (bigint)
synapse.payments.balance({ token? })             // USDFC deposited in Payments contract (bigint)
synapse.payments.serviceApproval({ ... })        // operator approval status
synapse.payments.decimals()
// Fund-moving (setup script ONLY): deposit / depositWithPermitAndApproveOperator / approveService
```

Confirm exact option shapes from `node_modules/@filoz/synapse-sdk/dist/src/**/*.d.ts` while implementing (types are authoritative). The SDK exports `SIZE_CONSTANTS` (`MIN_UPLOAD_SIZE`, `MAX_UPLOAD_SIZE`) — enforce both on the encrypted blob with legible errors; do not hardcode numbers.

---

## Tasks

1. **Config** (`src/config.ts`): add `FILIGHT_PRIVATE_KEY` (0x-hex), `FILIGHT_RPC_URL` (optional override), `FILIGHT_NETWORK` (default `calibration`, reject others), `FILIGHT_DATA_DIR` (default `~/.filight`). Validate lazily — only when a wallet tool runs.
2. **Crypto module** (`src/crypto.ts`): `generateKey()`, `loadOrCreateKey(dataDir)` (0600/0700 semantics above), `encrypt(plain, key) → blob`, `decrypt(blob, key) → plain` (decrypt ships now, used by tests; Phase 2 wires it to retrieval). Pure functions, no logging.
3. **Synapse factory** (`src/filecoin.ts`): single `getSynapse(cfg)` with lazy memoized init behind an injectable factory so tests stub it. Network guard lives here.
4. **Archive pipeline** (`src/archive.ts`): resolve exactly one session via `{ latest | sessionId | path }` (0 or 2+ selectors → error); read bytes; sha256; gzip (`node:zlib`); encrypt; size-guard vs `SIZE_CONSTANTS`; preflight payments (deposited balance > 0 and service approval present — else `isError` with remediation: "run `npm run setup`"); upload; append index entry (`O_APPEND`); return result. `dryRun: true` stops before upload and returns sizes + `getUploadCosts` estimate.
5. **MCP tools** (`src/server.ts`):
   - `session_archive` — input `{ latest?: boolean, sessionId?: string, path?: string, dryRun?: boolean }`. Output: index-entry fields + `durationMs` (+ `estimatedCosts` when dryRun). Surface `complete: false` from UploadResult as a warning field, not silent success.
   - `wallet_status` — no input. Output: `address`, `network`, native FIL balance, USDFC wallet balance, USDFC deposited, service-approval summary, all formatted via `decimals()`. Read-only; helpful `isError` when key missing.
6. **Payments setup script** (`scripts/setup-payments.ts`, run via `npm run setup -- --deposit <USDFC>`): prints address + current balances, requires explicit `--deposit` amount, interactive y/N confirm before sending, executes deposit + operator approval (pick the minimal correct v1 call from the types — `depositWithPermitAndApproveOperator` if it fits, else `deposit` + `approveService`), prints tx hashes, refuses if network ≠ calibration. Never callable via MCP.
7. **Tests** (vitest, fully offline — no test may construct a real Synapse client):
   - encrypt→decrypt round-trip byte-equal; tampered byte → auth failure; blob offsets match locked layout.
   - gzip round-trip; key file created 0600 and reused; loose-perms warning path.
   - selector resolution (latest/id/path, multi-selector error); index append shape with `schema: 1`.
   - network guard rejects `FILIGHT_NETWORK=mainnet`; size guard via stubbed `SIZE_CONSTANTS`; payments preflight failure returns remediation text; archive happy-path with stubbed Synapse (upload called once, index written).
8. **README:** update phase table (0 ✅, 1 ✅); add "Setup (Calibration)" section: faucet pointers (tFIL + USDFC — link the Synapse docs at https://synapse.filecoin.services/ rather than hardcoding faucet URLs), env vars, registration command, setup script usage, plaintext-key caveat from locked decision #9.
9. **Build + re-register** (env change requires re-add):
   ```
   npm test && npm run build
   claude mcp remove -s user filight
   claude mcp add -s user -e FILIGHT_PRIVATE_KEY=0x<TESTNET_KEY> filight -- node <ABS>/dist/index.js
   claude mcp list
   ```
10. **Commit:** `feat: phase 1 — encrypted archive to filecoin warm storage`.

## Acceptance criteria

- [ ] All tests green offline; no real network calls in vitest.
- [ ] Deps added are exactly `@filoz/synapse-sdk` + `viem`; no `ethers`, no `dotenv`.
- [ ] Server boots and serves `ping`/`session_list` with zero `FILIGHT_*` vars set.
- [ ] No fund-moving code reachable from any MCP tool (grep proves setup-only imports).
- [ ] `grep -rn "console.log" src/ scripts/` → zero matches; key material never logged.
- [ ] Index entries match locked schema; `~/.filight` is 0700, key is 0600.

## Manual verification (operator)

1. Create/fund a throwaway Calibration key (tFIL for gas + USDFC) — reuse the AAR spike key if it's still funded. Faucet links per README.
2. Re-register with `-e FILIGHT_PRIVATE_KEY=...`; start a **new** session; `/mcp` shows 3 tools.
3. `wallet_status` → balances render sanely.
4. `npm run setup -- --deposit 2` → confirm prompt → tx hashes; `wallet_status` now shows deposit + approval.
5. In a live session: archive with `dryRun: true` (sizes + cost estimate), then real archive of `latest` → pieceCid returned; `cat ~/.filight/archives.jsonl` shows the entry; `ls -la ~/.filight` shows 0700/0600.
6. Archive the same session again → second index entry (snapshot semantics), no error.

## STOP & REPORT

Same 8 sections as Phase 0: Summary / File tree / Layout-or-API findings (note any v1 type-shape surprises here) / Commands + outputs / Versions / Manual steps with real paths / Deviations & decisions / Blockers for Phase 2 (expected: none beyond a funded wallet — retrieval reuses the same stack).