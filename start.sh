#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8765}"
HOST="${HOST:-0.0.0.0}"
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || ifconfig | awk '/inet / && $2!="127.0.0.1" && $2!~/^169\.254/{print $2; exit}' || true)"
echo "DocScan Local running:"
echo "  Local:  http://127.0.0.1:${PORT}/"
if [[ -n "${LAN_IP}" ]]; then
  echo "  Mobile: http://${LAN_IP}:${PORT}/  (same Wi-Fi)"
fi
echo "Press Ctrl+C to stop."
if [[ "${NO_OPEN:-0}" != "1" ]]; then
  (sleep 0.6 && open "http://127.0.0.1:${PORT}/") >/dev/null 2>&1 &
fi
exec python3 -m http.server "${PORT}" --bind "${HOST}"
