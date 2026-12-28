#!/bin/bash
# 从安装包里取出 App，用全新的数据目录跑：后台、内置桥接、FFmpeg、退出后不留进程
set -euo pipefail
T=$(mktemp -d); D="$T/disk"
hdiutil attach -nobrowse -readonly -mountpoint "$D" "$1" >/dev/null
cp -R "$D/AX曲库后台.app" "$T/"; ls "$D"; hdiutil detach "$D" >/dev/null
BIN="$T/AX曲库后台.app/Contents/MacOS"
codesign --verify --strict "$T/AX曲库后台.app"
"$BIN/ffmpeg" -hide_banner -version | head -1
echo "版本 $("$BIN/ax-library" --self-check)"
export HOME="$T/home" AX_LIBRARY_PORT=5177 AX_BRIDGE_PORT=5178; mkdir -p "$HOME"
"$BIN/ax-library" --headless > "$T/log" 2>&1 & PID=$!
trap 'kill $PID 2>/dev/null || true; cat "$T/log"' EXIT
wait_for() { for _ in $(seq 40); do curl -fsS -m 2 "$1" 2>/dev/null && { echo; return 0; }; sleep 1; done; echo "[FAIL] 没有应答：$1"; return 1; }
wait_for http://127.0.0.1:5177/health
wait_for http://127.0.0.1:5178/health
curl -fsS -X POST -H 'X-AX-Page: 1' -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:5177/quit || true
sleep 3
if lsof -nP -iTCP:5177 -iTCP:5178 -sTCP:LISTEN; then echo '[FAIL] 退出后还有进程'; exit 1; fi
echo MAC_SMOKE_OK
