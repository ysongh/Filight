# Filight

Claude Flight Recorder — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Transcripts are treated as opaque blobs except for a narrow secret-shape redaction scan, and the archive pipeline (redact → gzip → encrypt → upload) is verifiable end-to-end via retrieval checks and PDP proofs.

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | MCP scaffold + local session discovery (`ping`, `session_list`) | ✅ |
| 1 | `session_archive` (gzip → AES-256-GCM → Warm Storage) + `wallet_status` + payments setup script | ✅ |
| 2 | `archive_list` + `session_retrieve` + `session_verify` — round-trip, byte-equal verification, PDP status | ✅ |
| 3 | Redaction pass + hash-chained local index + `index_verify` | ✅ |
| 4 | `SessionEnd` hook, full README, npm publish | ⏳ pending |

## Setup (Calibration testnet)

Filight runs against the Filecoin **Calibration testnet only** in this phase. MCP tools never move funds — deposits and approvals happen exclusively through the human-run setup script.

1. **Create a throwaway wallet** and fund it with tFIL (gas) and USDFC (storage payments). Faucet links are on the Synapse docs: <https://synapse.filecoin.services/>
2. **Register the MCP server with the key** (config comes from real env vars only — `.env` files are not supported; `dotenv` is permanently banned because v17+ writes to stdout and corrupts the MCP stdio transport):

   ```bash
   claude mcp remove -s user filight
   claude mcp add -s user -e FILIGHT_PRIVATE_KEY=0x<TESTNET_KEY> filight -- node /Users/{YOURUSERNAME}/Desktop/Filight/dist/index.js
   ```

   ⚠️ The key lands in **plaintext** in `~/.claude.json`. That is acceptable for a throwaway key holding testnet funds only, and forbidden for anything that has ever held real value.
3. **Deposit USDFC and approve the Warm Storage operator** (interactive; asks for confirmation before sending):

   ```bash
   export FILIGHT_PRIVATE_KEY=0x<TESTNET_KEY>   # shell session only
   npm run setup -- --deposit 2
   ```

4. In a **new** Claude Code session: `/mcp` shows 8 tools, `wallet_status` shows balances, then `session_archive` (try `dryRun: true` first for a cost estimate and redaction counts).

## Secret redaction

`session_archive` redacts secret-shaped text by default before gzip/encrypt/upload. Opt out with `redact: false` only when byte-for-byte transcript fidelity is more important than safety. Redaction never logs, returns, or stores matched values. Replacement tokens are deterministic and JSON-string-safe:

```text
[FILIGHT-REDACTED:<rule>:<sha256(match)[0:12]>]
```

Schema-2 index entries store `plaintextSha256` for the original transcript bytes, `redactedSha256` for the bytes actually sealed, and `redactions` as rule/count summaries only.

| Rule | Shape |
| --- | --- |
| `evm-private-key` | `0x[0-9a-fA-F]{64}` |
| `env-assignment` | Uppercase env-ish names containing `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, or `CREDENTIAL`, then `=` or `:`, with only the value replaced |
| `aws-access-key-id` | `AKIA[0-9A-Z]{16}` |
| `github-token` | `gh[pousr]_...` token shapes |
| `api-key-prefixes` | `sk-ant-...`, `sk-...`, `sk_live_...`, and `xox...` token shapes |
| `jwt` | Three-part JWTs beginning with `eyJ...eyJ...` |
| `pem-block` | Private-key PEM blocks, including JSON strings with escaped `\n` |

Bare 64-hex strings are deliberately **not** redacted because they collide with normal SHA-256 hashes in transcripts, including Filight's own output. Use the env-assignment rule as the backstop for values presented as `*_KEY=...`, `*_SECRET: ...`, and similar names.

## Restore & verify

Use `archive_list` to find a `pieceCid`. `session_verify` reports shallow PDP/retrieval status by default; pass `deep: true` to also download, authenticate, decrypt, gunzip, and hash in memory without writing a transcript. `session_retrieve` restores bytes to `~/.filight/restored/<sessionId>-<unix-ts>.jsonl` by default, or to an absolute `output` path outside `~/.claude`.

For the round-trip proof, run the redaction-aware harness:

```bash
npx tsx scripts/e2e-roundtrip.ts
```

It archives the latest session, retrieves the returned `pieceCid`, locally recomputes `redact(original)`, and byte-compares the restored file against those redacted bytes. When `redactionsApplied` is 0, that is byte-identical to the original.

## Index verification

`~/.filight/archives.jsonl` is append-only. Legacy schema-1 lines are preserved as historical prefix bytes. Every schema-2 line stores `prevHash`, the SHA-256 of all file bytes before that line; appends are serialized by `~/.filight/index.lock` with 30-second stale-lock stealing and a stderr warning. `index_verify` walks the file once and returns `valid`, entry counts, the first invalid line when detected, and `headHash` (the SHA-256 of the whole file for future external anchoring).

### Environment variables

| Variable | Meaning |
| --- | --- |
| `FILIGHT_PRIVATE_KEY` | 0x-hex Calibration private key (required for `wallet_status`, `session_archive`, `session_retrieve`, and `session_verify`) |
| `FILIGHT_NETWORK` | `calibration` (default; the only accepted value) |
| `FILIGHT_RPC_URL` | Optional RPC endpoint override |
| `FILIGHT_DATA_DIR` | Data directory (default `~/.filight`) |

### Data directory

`~/.filight` (mode 0700) holds the AES-256-GCM encryption key (`key`, mode 0600, created lazily on first archive), the append-only archive index (`archives.jsonl`), the index lock (`index.lock` while appending), and restored transcripts under `restored/`. Encrypted blobs use the layout `[12-byte nonce][ciphertext][16-byte GCM auth tag]` over the gzipped redacted transcript bytes. **Losing the key file means losing the ability to decrypt every archive** — back it up if the archives matter.
