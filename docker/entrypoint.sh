#!/bin/sh
# コンテナの入口。API キーは secret ファイルから読み、Node の権限モデルで読み書きできる場所を絞って起動する。
# 設計: docs/security-throughput-plan.md S4
set -eu
if [ -r /run/secrets/openrouter_api_key ]; then
  OPENROUTER_API_KEY="$(cat /run/secrets/openrouter_api_key)"
  export OPENROUTER_API_KEY
fi
mkdir -p "$HOME"
# --allow-child-process は pi の起動に要る。子プロセスは Node の権限モデルの外で動くので、その境界はコンテナが受け持つ。
exec node --permission --disable-warning=SecurityWarning \
  --allow-fs-read=/app \
  --allow-fs-write=/app/data \
  --allow-child-process \
  /app/src/cli.ts "$@"
