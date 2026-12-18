#!/bin/sh
# コンテナの入口。API キーは secret ファイルから読み、Node の権限モデルで読み書きできる場所を絞って起動する。
# 設計: docs/security-throughput-plan.md S4
set -eu
if [ -r /run/secrets/openrouter_api_key ]; then
  OPENROUTER_API_KEY="$(cat /run/secrets/openrouter_api_key)"
  export OPENROUTER_API_KEY
fi
mkdir -p "$HOME"
# pi の実体のパスを PI_BIN にする（CLI の事前確認が pi の有無を確かめられる）。
# pi が無いイメージ（INSTALL_PI=0）では存在しないパスを渡し、実モデルの run は呼び出し前に environment エラーで止まる。
if pi_path=$(command -v "${PI_BIN:-pi}" 2>/dev/null); then
  PI_BIN=$(readlink -f "$pi_path")
  # pi のパッケージのディレクトリ（.../node_modules/@scope/name）。pi 自身もこの権限モデルの下で動くので、ここを読めるようにする。
  PI_PKG=${PI_BIN%%/dist/*}
else
  PI_BIN=/usr/local/bin/pi-not-installed
  PI_PKG=$PI_BIN
fi
export PI_BIN
# Node の権限モデルは子プロセスの node（pi）にも引き継がれる。pi が読めるのは自分のパッケージとアプリ、
# 書けるのは data/ と HOME（tmpfs 上）だけになる。--allow-child-process は pi の起動に要る。
# pi は --no-skills でも /app から上へ .agents/skills と .git を探すので、その 2 つ（どちらも存在しない）だけ読ませる。
exec node --permission --disable-warning=SecurityWarning \
  --allow-fs-read=/app \
  --allow-fs-read="$PI_PKG" \
  --allow-fs-read="$HOME" \
  --allow-fs-read=/.agents/skills --allow-fs-read=/.git \
  --allow-fs-write=/app/data \
  --allow-fs-write="$HOME" \
  --allow-child-process \
  /app/src/cli.ts "$@"
