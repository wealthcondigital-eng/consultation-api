#!/usr/bin/env bash
#
# Install free, on-server transcription: whisper.cpp and its "small" model.
#
# Once, from the repository root (safe to run again — it skips what is done):
#
#   bash scripts/setup-whisper.sh
#
# Installs to /srv/consultation/whisper, outside the API folder, so a redeploy
# never removes it. The API's TranscriptWorker finds it there by default; see
# WHISPER_BIN / WHISPER_MODEL / WHISPER_THREADS in api/.env.example.
#
# The build runs at the lowest CPU priority on one core, so the live API keeps
# answering while it compiles (a few minutes).
set -euo pipefail

HOST="${DEPLOY_HOST:-root@103.127.31.153}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/consultation_deploy}"

ssh -i "$KEY" -o BatchMode=yes "$HOST" 'bash -s' <<'REMOTE'
set -euo pipefail

VERSION=v1.9.4
ROOT=/srv/consultation/whisper
MODEL=ggml-small-q5_1.bin
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL"

mkdir -p "$ROOT/bin" "$ROOT/models"

echo "==> build tools"
if ! command -v cmake >/dev/null || ! command -v g++ >/dev/null || ! command -v make >/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential cmake >/dev/null
fi
echo "    $(cmake --version | head -1), $(g++ --version | head -1)"

echo "==> whisper.cpp $VERSION"
if [ -x "$ROOT/bin/whisper-cli" ] && [ "$(cat "$ROOT/VERSION" 2>/dev/null)" = "$VERSION" ]; then
  echo "    already built"
else
  rm -rf "$ROOT/src"
  git clone -q --depth 1 --branch "$VERSION" https://github.com/ggml-org/whisper.cpp.git "$ROOT/src"
  cd "$ROOT/src"
  # Static, so the binary needs nothing from the build folder at run time.
  nice -n 19 cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON >/dev/null
  nice -n 19 cmake --build build -j 1 --config Release --target whisper-cli >/dev/null
  install -m 0755 build/bin/whisper-cli "$ROOT/bin/whisper-cli"
  echo "$VERSION" > "$ROOT/VERSION"
  cd "$ROOT" && rm -rf "$ROOT/src"
  echo "    built"
fi

echo "==> model $MODEL"
if [ -s "$ROOT/models/$MODEL" ] && [ "$(stat -c %s "$ROOT/models/$MODEL")" -gt 150000000 ]; then
  echo "    already downloaded"
else
  curl -fsSL "$MODEL_URL" -o "$ROOT/models/$MODEL.part"
  mv "$ROOT/models/$MODEL.part" "$ROOT/models/$MODEL"
  echo "    downloaded $(du -h "$ROOT/models/$MODEL" | cut -f1)"
fi

echo "==> check"
"$ROOT/bin/whisper-cli" --help >/dev/null 2>&1 && echo "    whisper-cli runs"
ls -la "$ROOT/bin/whisper-cli" "$ROOT/models/$MODEL" | awk '{print "    " $5 "  " $9}'
REMOTE
