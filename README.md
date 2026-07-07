# Filight

Claude Flight Recorder — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Transcripts are treated as opaque blobs — the server never parses their contents — and the archive pipeline (gzip → encrypt → upload) is verifiable end-to-end via byte-equal retrieval checks and PDP proofs.

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | MCP scaffold + local session discovery (`ping`, `session_list`) | ✅ |
| 1 | `session_archive` (gzip → AES-256-GCM → Warm Storage) + `wallet_status` + payments setup script | ✅ |
| 2 | `archive_list` + `session_retrieve` + `session_verify` — round-trip, byte-equal verification, PDP status | ✅ |
| 3 | Redaction pass + hash-chained local index | ⏳ pending |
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

4. In a **new** Claude Code session: `wallet_status` shows balances, then `session_archive` (try `dryRun: true` first for a cost estimate).

## Restore & verify

Use `archive_list` to find a `pieceCid`. `session_verify` reports shallow PDP/retrieval status by default; pass `deep: true` to also download, authenticate, decrypt, gunzip, and hash in memory without writing a transcript. `session_retrieve` restores bytes to `~/.filight/restored/<sessionId>-<unix-ts>.jsonl` by default, or to an absolute `output` path outside `~/.claude`.

For the round-trip proof, archive a finished session, retrieve its returned `pieceCid`, then compare the restored file with the original:

```bash
diff ~/.claude/projects/<munged>/<id>.jsonl ~/.filight/restored/<id>-<ts>.jsonl && echo IDENTICAL
```

### Environment variables

| Variable | Meaning |
| --- | --- |
| `FILIGHT_PRIVATE_KEY` | 0x-hex Calibration private key (required for `wallet_status`, `session_archive`, `session_retrieve`, and `session_verify`) |
| `FILIGHT_NETWORK` | `calibration` (default; the only accepted value) |
| `FILIGHT_RPC_URL` | Optional RPC endpoint override |
| `FILIGHT_DATA_DIR` | Data directory (default `~/.filight`) |

### Data directory

`~/.filight` (mode 0700) holds the AES-256-GCM encryption key (`key`, mode 0600, created lazily on first archive) and the append-only archive index (`archives.jsonl`). Encrypted blobs use the layout `[12-byte nonce][ciphertext][16-byte GCM auth tag]` over the gzipped transcript bytes. **Losing the key file means losing the ability to decrypt every archive** — back it up if the archives matter.
