#!/usr/bin/env bash
set -euo pipefail

FILIGHT_DIR="$HOME/.filight"
mkdir -p "$FILIGHT_DIR"
chmod 700 "$FILIGHT_DIR" 2>/dev/null || true

if [[ -f "$FILIGHT_DIR/wallet.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$FILIGHT_DIR/wallet.env"
  set +a
fi

PAYLOAD="$(cat)"
TP="$(
  printf '%s' "$PAYLOAD" | node -e 'let s=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => { s += c; }); process.stdin.on("end", () => { try { const v = JSON.parse(s); const p = v && typeof v.transcript_path === "string" ? v.transcript_path : ""; process.stdout.write(p); } catch { process.stdout.write(""); } });' || true
)"

if [[ -z "$TP" ]]; then
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/index.js" ]]; then
  FILIGHT_BIN="$SCRIPT_DIR/index.js"
else
  FILIGHT_BIN="$(cd "$SCRIPT_DIR/.." && pwd)/dist/index.js"
fi

if command -v setsid >/dev/null 2>&1; then
  setsid nohup node "$FILIGHT_BIN" --archive-hook "$TP" >> "$FILIGHT_DIR/hook.log" 2>&1 < /dev/null &
else
  nohup node "$FILIGHT_BIN" --archive-hook "$TP" >> "$FILIGHT_DIR/hook.log" 2>&1 < /dev/null &
fi

exit 0
