#!/usr/bin/env bash
# コンテナの最小権限と egress の許可リストを、compose.yaml の設定そのもので確かめる（CI 用）。
# 前提: イメージ $BRAINSTORM_IMAGE（既定 harness-storming:ci、pi なしでよい）がビルド済み:
#   docker build --build-arg INSTALL_PI=0 -t harness-storming:ci .
# 手元の harness-storming:local（pi 入り）は上書きしない。rootless podman なら:
#   COMPOSE="podman-compose -f compose.yaml -f compose.podman.yaml" scripts/ci-container-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE=${COMPOSE:-docker compose}

export BRAINSTORM_IMAGE=${BRAINSTORM_IMAGE:-harness-storming:ci}
# 手元の履歴（./data）と secrets/ に触れないよう、使い捨ての data とダミーの鍵を使う。
BRAINSTORM_DATA=$(mktemp -d)
OPENROUTER_KEY_FILE=$(mktemp)
export BRAINSTORM_DATA OPENROUTER_KEY_FILE
printf 'sk-dummy' > "$OPENROUTER_KEY_FILE"
# rootful docker ではコンテナの uid 1000 がホストの別ユーザなので、使い捨ての data だけ書けるようにする。
# rootless podman（compose.podman.yaml の keep-id）では不要だが、害はない。
chmod 777 "$BRAINSTORM_DATA"
cleanup() {
  $COMPOSE down --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$BRAINSTORM_DATA" "$OPENROUTER_KEY_FILE" 2>/dev/null || true
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

step "offline mock run with no network"
$COMPOSE run --rm -T brainstorm-offline > /tmp/offline.txt || fail "offline run"
grep -q "Next steps:" /tmp/offline.txt || fail "offline run printed no result"

step "loop under the sandbox principal"
$COMPOSE run --rm -T --no-deps brainstorm loop --runs 3 --concurrency 2 --mock --offline --json > /tmp/loop.json || fail "loop"
grep -q '"schema": "brainstorm.loop.v1"' /tmp/loop.json || fail "loop contract"

step "RBAC: the agent principal may not loop (exit 4)"
set +e
$COMPOSE run --rm -T --no-deps -e BRAINSTORM_PRINCIPAL=agent brainstorm loop --runs 1 --mock --offline > /dev/null 2>&1
code=$?
set -e
[ "$code" = 4 ] || fail "expected exit 4, got $code"

step "writes outside data/ are denied"
if $COMPOSE run --rm -T --no-deps brainstorm report --out /app/report.html > /dev/null 2>&1; then fail "wrote outside data/"; fi

step "root file system is read-only and capabilities are dropped"
$COMPOSE run --rm -T --no-deps --entrypoint sh brainstorm -c '! touch /usr/x 2>/dev/null && [ "$(id -u)" = 1000 ] && grep -q "CapEff:\s*0000000000000000" /proc/self/status' || fail "hardening"

step "egress: only allow-listed hosts are reachable, and only through the proxy"
$COMPOSE up -d egress-proxy
# 起動直後はまだ待ち受けていないことがある。待ち受けを告げる行が出るまで待つ。
for _ in $(seq 1 30); do $COMPOSE logs egress-proxy 2>/dev/null | grep -q "egress proxy on" && break; sleep 0.5; done
$COMPOSE logs egress-proxy 2>/dev/null | grep -q "egress proxy on" || fail "egress proxy did not start"
probe='
const get = async (u) => { try { return (await fetch(u, { signal: AbortSignal.timeout(15000) })).status } catch { return "blocked" } };
const allowed = await get("https://openrouter.ai/api/v1/models");
const denied = await get("https://example.com/");
console.log(JSON.stringify({ allowed, denied }));
if (allowed === "blocked" || denied !== "blocked") process.exit(1);
'
$COMPOSE run --rm -T --entrypoint node brainstorm --input-type=module -e "$probe" || fail "egress allow-list"
# ホストの ollama（OLLAMA_BASE_URL）への通信はプロキシが通す。CI に ollama は無く接続自体は失敗するので、
# 応答ではなくプロキシの判断の記録で確かめる。
$COMPOSE run --rm -T --entrypoint node brainstorm --input-type=module -e '
await fetch(process.env.OLLAMA_BASE_URL + "/api/tags", { signal: AbortSignal.timeout(15000) }).catch(() => {});
' || true
$COMPOSE logs egress-proxy | grep -q '"host":"host.docker.internal","port":11434,"allowed":true' || fail "the proxy does not allow the host ollama"
# プロキシを使わずに直接出ようとしても、内部ネットワークなので届かない。
$COMPOSE run --rm -T --entrypoint node -e NODE_USE_ENV_PROXY=0 brainstorm --input-type=module -e "$probe" && fail "direct egress was possible"
$COMPOSE logs egress-proxy | grep -q '"host":"example.com","port":443,"allowed":false' || fail "proxy did not log the denied host"
echo "all container checks passed"
