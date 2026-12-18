#!/usr/bin/env bash
# コンテナの最小権限と egress の許可リストを、compose.yaml の設定そのもので確かめる（CI 用）。
# 前提: harness-storming:local がビルド済み。docker compose（または podman compose）が使える。
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE=${COMPOSE:-docker compose}

# 手元の履歴（./data）を汚さないよう、使い捨ての data を使う。コンテナの uid 1000 が書けるようにする。
BRAINSTORM_DATA=$(mktemp -d)
export BRAINSTORM_DATA
chmod 777 "$BRAINSTORM_DATA"
mkdir -p secrets
created_secret=0
if [ ! -f secrets/openrouter_api_key ]; then printf 'sk-dummy' > secrets/openrouter_api_key; created_secret=1; fi
cleanup() {
  $COMPOSE down --remove-orphans >/dev/null 2>&1 || true
  [ "$created_secret" = 1 ] && rm -f secrets/openrouter_api_key
  rm -rf "$BRAINSTORM_DATA" 2>/dev/null || true
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

step "offline mock run with no network"
$COMPOSE run --rm -T brainstorm-offline > /tmp/offline.txt || fail "offline run"
grep -q "次の一手" /tmp/offline.txt || fail "offline run printed no result"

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
probe='
const get = async (u) => { try { return (await fetch(u, { signal: AbortSignal.timeout(15000) })).status } catch { return "blocked" } };
const allowed = await get("https://openrouter.ai/api/v1/models");
const denied = await get("https://example.com/");
console.log(JSON.stringify({ allowed, denied }));
if (allowed === "blocked" || denied !== "blocked") process.exit(1);
'
$COMPOSE run --rm -T --entrypoint node brainstorm --input-type=module -e "$probe" || fail "egress allow-list"
# プロキシを使わずに直接出ようとしても、内部ネットワークなので届かない。
$COMPOSE run --rm -T --entrypoint node -e NODE_USE_ENV_PROXY=0 brainstorm --input-type=module -e "$probe" && fail "direct egress was possible"
$COMPOSE logs egress-proxy | grep -q '"host":"example.com","port":443,"allowed":false' || fail "proxy did not log the denied host"
echo "all container checks passed"
