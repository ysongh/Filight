# Filight

Claude Flight Recorder — an MCP server that archives Claude Code session transcripts to Filecoin Warm Storage with client-side encryption and tamper-evident hash chaining. Transcripts are treated as opaque blobs — the server never parses their contents — and the archive pipeline (gzip → encrypt → upload) is verifiable end-to-end via byte-equal retrieval checks and PDP proofs.

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | MCP scaffold + local session discovery (`ping`, `session_list`) | ✅ |
| 1 | `session_archive` — gzip → encrypt → Synapse Warm Storage (Calibration testnet) | ⏳ pending |
| 2 | `session_retrieve` + `session_verify` — round-trip, byte-equal verification, PDP status | ⏳ pending |
| 3 | Redaction pass + hash-chained local index | ⏳ pending |
| 4 | `SessionEnd` hook, full README, npm publish | ⏳ pending |
