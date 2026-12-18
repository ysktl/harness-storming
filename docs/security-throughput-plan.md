# セキュリティ・権限とループ量産の設計

## 実装状況（2026-12-18）

S1〜S7 をすべて実装した。S7 は当初「今後」に置いた 4 項目と、実モデルの代わりに使う検証の仕組みである。

| 項目 | 実装 |
|---|---|
| S1 モデル自動切替 | `src/adapters/router.ts` の `RoutedLlm`。設定は `harness.yaml` の `routing` |
| S2 API レートリミット | `src/adapters/ratelimit.ts` の `RateLimitedLlm`（provider ごとの rpm と同時実行数）と `CallBudget`（呼び出し総数の上限）。利用者ごとの実行回数上限は S3 の `max_runs_per_hour` |
| S3 RBAC | `config/rbac.yaml` と `src/agent/authz.ts`。書き込み（run・loop・review）はユースケース層で、読み取りは各入口で権限を確かめる。run と review に `actor` を記録する |
| S4 サンドボックス | `Dockerfile`・`compose.yaml`。非 root・読み取り専用ルート FS・全 capability 削除・Node の権限モデル。pi 子プロセスへ渡す環境変数を許可リストに絞る（`PiCliLlm`） |
| S5 ループ量産 | `src/harness/loop.ts` の `runLoop` と CLI の `loop`。run を並行に回し、run 間でも反発をかける。1 run 内の生成モデルも並列に呼ぶ |
| S6 契約 | エラーコード `forbidden`・`quota_exceeded` を追加。新しい結果 `brainstorm.loop.v1` |
| S7 残りの項目と擬似実機検証 | egress プロキシ（`src/sandbox/egress_proxy.ts`）、冷却状態の保存（`data/model_health.json`）、プロセス間ロック（`src/storage/lock.ts`）、埋め込みの流量制限（`RateLimitedEmbedder`）。偽 pi・偽 OpenRouter・CI（`.github/workflows/ci.yml`） |

コンテナは `podman build --build-arg INSTALL_PI=0` で組み立て、compose と同じ制限（非 root・読み取り専用・capability なし・ネットワークなし）で `loop --mock --offline` が通ること、`data/` の外への書き込みが拒否されること、principal `agent` の `loop` が終了コード 4 になることを確かめた。S7 のあと、`scripts/ci-container-check.sh` を podman-compose で通した。egress プロキシ経由で OpenRouter に届き、許可リストに無いホストと、プロキシを通らない直接の通信は届かなかった。実モデルを呼ぶ確認は、方針どおり S7 の擬似検証で代えている。pi が `OPENROUTER_API_KEY` を読むことは、まだ前提のままである。

## 目的

このハーネスを、1 人がローカルで回す道具から、次の使い方に耐える道具にする。

- エージェント（pi のツール）や複数の人が同じ履歴を使う。
- 無料枠のモデルを使い、レート制限や残高不足に当たっても止まらずに回り続ける。
- 長時間・大量に回す（「ブレストは質より量」）。

量を増やすと、外部 API への呼び出しと、モデル出力を扱う面がそのまま増える。そこで、量産の仕組みと、それを安全に回すための権限・制限・隔離を同じ設計で扱う。

## 現状と課題

| 観点 | 現状 | 課題 |
|---|---|---|
| モデル障害 | `withRetry` で同じモデルを 2 回まで再試行する | 402（残高不足）や 429（レート制限）のモデルを再試行しても無駄。別のモデルに切り替えない |
| 外部 API の流量 | 制限なし | 並行に回すと無料枠の rpm をすぐ超え、429 の嵐になる |
| 呼び出し回数 | 上限なし | 暴走やループで課金・枠を使い切る |
| 権限 | 誰でも全操作できる | エージェントが勝手に大量実行・採否記録できる。誰が実行・採否したか残らない |
| 実行環境 | ホストでそのまま動く | pi 子プロセスにホストの環境変数（他サービスのトークンなど）がすべて渡る。ファイルシステム全体に書ける |
| 量 | 1 コマンド 1 run。生成モデルは順に呼ぶ | 量を出すには手でコマンドを繰り返すしかない。並行に回すと run 同士で反発がかからない |

## 設計原則

1. **コアはインターフェースだけを見る。** 切替・流量制限・予算は `LlmClient` のデコレータとして重ね、`runner.ts` や層のコードには入れない。pi 固有コードは今までどおりアダプタに閉じる。
2. **既定は安全側、緩めるのは設定で明示する。** ただし、ローカルの 1 人利用を壊さない既定にする（`rbac.yaml` の `default` は `admin`。共有環境では `viewer` に下げる）。
3. **権限の確認は境界でだけ行う。** 書き込み（run・loop・review）はユースケース層で確かめる。どの入口から呼んでも抜けられない。読み取りは入口（CLI・pi コマンド・ツール）で確かめる。
4. **記録で追える。** 誰が実行・採否したか（`actor`）、どのモデルが実際に応答したか、何回切り替えたかを履歴に残す。
5. **隔離は多層にする。** コンテナ（OS）、Node の権限モデル（プロセス）、子プロセスの環境変数（認証情報）の 3 層で絞る。
6. **量は並行とスケジューリングで稼ぐ。** temperature は上げない（上限 1.2 は維持）。多様性は今までどおりシード・軸・反発で稼ぐ。

## 全体構成

```text
CLI / pi コマンド / pi ツール（入口: principal を決め、読み取りの権限を確かめる）
        │ actor
        ▼
ユースケース層（brainstorm / brainstormLoop / reviewIdea: 権限と実行回数上限を確かめる）
        │
        ▼
runLoop（並行に run を回す。停止条件・連続失敗・予算）
        │
        ▼
runBrainstorm（1 run。生成モデルを並列に呼び、run 間の反発には共有索引を使う）
        │ LlmClient
        ▼
RoutedLlm（失敗したモデルを冷却し、代替モデルへ切り替える）
        ▼
RateLimitedLlm（provider ごとの rpm・同時実行数、CallBudget）
        ▼
PiCliLlm / PiRegistryLlm / MockLlm
```

## 機能

### S1. モデル自動切替（`RoutedLlm`）

呼び出しが失敗したら、失敗の種類で分類し、そのモデルを一定時間「冷却中」にして、次の候補モデルで呼び直す。

| 種類 | 判定（エラーメッセージ） | 既定の冷却 |
|---|---|---|
| `rate_limited` | `429`、`rate limit`、`too many requests` | 60 秒。`retry-after` があればその秒数 |
| `exhausted` | `402`、`insufficient`、`credit`、`quota` | 1 時間 |
| `unavailable` | `404`、`model not found`、`no endpoints` | 1 時間 |
| `transient` | `5xx`、`timeout`、`ECONNRESET`、`overloaded`、`empty response` | 15 秒 |

- 候補の順は「要求されたモデル → `routing.fallback_models` の順」。冷却中のモデルは飛ばす。
- 上の表に当たらない失敗（入力の誤り、予算切れ、中断）は切り替えずにそのまま投げる。
- すべて冷却中なら `all models cooling down` を投げ、`runner.ts` の `withRetry` が待って再試行する。
- 冷却状態はプロセス内で共有する。`loop` の中では、ある run で 402 になったモデルを後続の run も避ける。
- 切替が起きたら `LlmOptions.onEvent` で知らせる。runner は失敗をこれまでどおり `errors`（エージェントには `warnings`）に記録し、案の `model` には実際に応答したモデルを入れる。

### S2. API レートリミットと予算

**外向き（モデル API）:** `RateLimitedLlm` が provider（モデル ID の最初の `/` より前）ごとに次を守る。

- `rpm`: 直近 60 秒の呼び出し開始数の上限（スライディングウィンドウ）。
- `concurrency`: 同時に実行中の呼び出し数の上限。
- 枠が空くまでの待ちが `max_wait_ms` を超えるなら待たずに `rate_limited` として失敗させる。`RoutedLlm` はこれを受けて別の provider のモデルへ切り替える。

**呼び出し総数:** `CallBudget` がプロセス（または 1 回の `loop`）での呼び出し回数を数え、上限を超えたら `call budget exhausted` を投げる。`loop` は予算が尽きたら新しい run を始めずに止まる。

**利用者ごと（入口側）:** `rbac.yaml` の `max_runs_per_hour` で、principal ごとの直近 1 時間の run 数を制限する。数は履歴（run の `actor`）から数えるので、プロセスをまたいでも効く。超えたら `quota_exceeded` を返す。

モックの実行では外部 API を呼ばないので、`RateLimitedLlm` を挟まない（予算だけは数える）。

### S3. RBAC

`config/rbac.yaml`:

```yaml
roles:
  viewer:   [read, report]
  reviewer: [read, report, review]
  operator: [read, report, review, run]
  admin:    [read, report, review, run, loop]
principals:
  agent: { role: operator, max_runs_per_hour: 10 }
default: { role: admin }
```

| 権限 | 対象 |
|---|---|
| `read` | `search` `show` `history` `clusters`、ツール `search_ideas` `get_idea` |
| `report` | `report` |
| `review` | `review` `triage`、ツール `review_idea` |
| `run` | `run`、ツール `brainstorm` |
| `loop` | `loop` |

- **principal の決め方:** pi のツール（モデルが呼ぶ）は常に `agent`。CLI と pi のスラッシュコマンド（人が打つ）は環境変数 `BRAINSTORM_PRINCIPAL`、なければ OS のユーザ名。`principals` に無い名前は `default` の役割になる。
- **これは認可であって認証ではない。** principal は起動した側（シェル、コンテナ、pi 拡張）が名乗る。ローカルの 1 人利用では `default: admin` なので、名乗りを変えても権限は上がらない。共有環境では `default` を `viewer` にし、コンテナの起動設定で `BRAINSTORM_PRINCIPAL` を固定する。ネットワーク越しの入口（MCP・HTTP）を足すときは、その入口で認証して principal を決める。
- **監査:** run と review のイベントに `actor` を記録する。`get_idea` の来歴にも `actor` を出す（追加のみ）。
- **エラー:** 権限が無ければ `forbidden`、上限を超えたら `quota_exceeded`。CLI の終了コードはどちらも 4。
- 設定は `config.ts` で読み込み時に検証する。未知の権限名、存在しない役割、未定義の `default` は起動時にエラーにする。

### S4. コンテナでの最小権限サンドボックス

3 層で絞る。

**1. コンテナ（`compose.yaml`）**

| 設定 | 値 | 理由 |
|---|---|---|
| `user` | `1000:1000`（非 root） | root での実行をやめる |
| `read_only` | `true` | ルート FS への書き込みを禁止。書けるのは `data/` のボリュームと `/tmp`（tmpfs）だけ |
| `cap_drop` | `ALL` | capability を一切持たない |
| `security_opt` | `no-new-privileges:true` | setuid などで権限を上げられない |
| `pids_limit` `mem_limit` `cpus` | 256 / 1g / 2 | 暴走したときの被害を抑える |
| `secrets` | `openrouter_api_key`（ファイル） | API キーを環境変数やイメージに焼き込まない。起動時に読んで pi の子プロセスにだけ渡す |
| `config/` | 読み取り専用でマウント | 実行中に設定（権限表を含む）を書き換えられない |

オフラインの確認用に `network_mode: none` のサービス（`brainstorm-offline`）も用意する。

**2. Node の権限モデル** — コンテナの中では `node --permission` で起動する。読めるのはアプリのディレクトリ、書けるのは `data/` だけにする。子プロセスは pi の起動にだけ必要なので `--allow-child-process` を付ける。`--allow-addons` と `--allow-worker` は付けない。権限モデルは子プロセスの node（pi）にも引き継がれる（S9 で実機で確かめた。当初は「外で動く」と誤って書いていた）。そのため pi に読ませるのは、自分のパッケージ・一時的なホーム・pi が探しに行く存在しない 2 つのパス（`/.agents/skills`・`/.git`）だけで、書けるのは `data/` とホームだけになる。

**3. pi 子プロセスの環境変数** — `PiCliLlm` は子プロセスに許可リストの環境変数だけを渡す（`PATH` `HOME` `LANG` `LC_*` `TMPDIR` `XDG_*` `PI_*` `OPENROUTER_API_KEY` と proxy・CA 証明書の設定）。ホストにある他サービスのトークンは渡らない。pi は今までどおり `--no-tools --no-extensions --no-mcp` などで、ツール実行を一切しない状態で呼ぶ。

### S5. ループ量産（`loop`）

```text
node src/cli.ts loop --runs 50 --concurrency 3            # 50 run を 3 並行で
node src/cli.ts loop --duration 30m --max-calls 400       # 30 分か 400 呼び出しで止める
node src/cli.ts loop --runs 20 --mock --offline           # オフラインで量産の動作確認
```

- **停止条件:** `--runs`・`--duration`・予算（`--max-calls`、既定は `loop.max_calls`）・連続失敗（`loop.max_consecutive_failures`）・実行回数上限・Ctrl-C のうち最初に当たったもの。Ctrl-C を 1 回押すと新しい run を始めずに実行中の run を待つ。2 回押すと中断する。
- **並行:** `--concurrency` 個のワーカーが run を取り合う。流量は S2 の制限が抑えるので、並行数を上げても 429 の嵐にはならない。
- **run 間の反発:** 並行して走る run は、互いの結果を履歴ファイルからはまだ読めない。そこで `loop` が共有の索引（`RunDeps.sharedIndex`）を渡し、各 run は類似度ゲートを通った案をそこへ足す。後から来た案は、同時に走っている他の run の案とも比べられる。
- **run 内の並列:** 生成モデルを順に呼ぶのをやめ、並列に呼ぶ。類似度ゲートは設定の順に通すので、結果は呼び出しの完了順に依存しない。
- **run_id:** `<loop_id>-<連番>`（例 `a1b2c3d4-007`）。あとで `search --run-id` や `report` で追える。
- **結果:** 人間向けには集計（run 数、生成数、ゲート通過数、選出数、モデル切替数、呼び出し数、毎分の案数）と次の一手を出す。`--json` では `brainstorm.loop.v1` を出す。
- **権限:** `loop` 権限（既定では `admin` だけ）が必要。エージェントのツールには出さない。各 run の前に実行回数上限を確かめる。

量を出したあとの絞り込みは、既存の評価層（top_k とワイルドカード）、`triage`、`report` がそのまま受け持つ。

### S6. 契約の変更

- `brainstorm.error.v1` に `forbidden` と `quota_exceeded` を追加する。既存のコードと形は変えないので版は上げない。
- `brainstorm.idea.v1` の `provenance` に `actor`（`string | null`）を追加する。追加のみ。
- `brainstorm.loop.v1` を新設する。

## 設定の追加（`config/harness.yaml`）

```yaml
routing:
  fallback_models: [ … ]          # 失敗・冷却中のモデルの代わりに順に試す
  cooldown_ms: { rate_limited: 60000, exhausted: 3600000, unavailable: 3600000, transient: 15000 }
rate_limits:
  max_wait_ms: 20000
  providers:
    default:    { rpm: 20, concurrency: 2 }
    openrouter: { rpm: 20, concurrency: 4 }
loop:
  concurrency: 2
  max_consecutive_failures: 3
  max_calls: 300
```

## テスト

ネットワークを使わず、時計と sleep を差し替えて決定論的に確かめる。

| 対象 | 確かめること |
|---|---|
| `RateLimitedLlm` | rpm を超えた呼び出しが窓が空くまで待つ。待ちが `max_wait_ms` を超えると `rate_limited` で失敗する。同時実行数を超えない。予算を超えると失敗する |
| `RoutedLlm` | 402・429 で代替モデルへ切り替え、冷却中のモデルを飛ばす。冷却が明けたら元のモデルに戻る。分類できない失敗は切り替えない。中断は切り替えない |
| runner | 切替が起きた案の `model` が実際に応答したモデルになり、失敗が `errors` に残る。共有索引に入った案を反発し、自分の案を足す。生成モデルを並列に呼んでも同じ run_id で同じ案になる（既存の再現テスト） |
| RBAC | 役割ごとの許可・拒否、`agent` の実行回数上限、`actor` の記録、設定の検証エラー |
| `loop` | 指定数の run を並行に回す。run 間で同じ案が選ばれない。予算・連続失敗・時間・Ctrl-C 相当の合図で止まる |
| CLI | `BRAINSTORM_PRINCIPAL=agent` の `loop` が終了コード 4 になり、`run` は通る。`loop` の人間向け出力と `--json` |

## S7. 残りの項目と擬似実機検証

### egress の許可リスト

`src/sandbox/egress_proxy.ts` は依存のない転送プロキシで、`CONNECT`（HTTPS）と平文 HTTP の絶対 URI を扱う。

- 許可するのは `EGRESS_ALLOW`（既定は `openrouter.ai`）と、`config/seeds.yaml` の rss ソースのホストだけ。ポートを書かなければ HTTPS は 443、HTTP は 80 だけを許す。IP アドレスの直指定は常に拒否する。
- 判断は 1 行ずつ JSON で標準エラーに書く（監査ログ）。
- `compose.yaml` では、アプリを外に出られない `sandbox` ネットワーク（`internal: true`）にだけ置き、プロキシだけを `sandbox` と `egress` の両方につなぐ。アプリには `HTTPS_PROXY` と `NODE_USE_ENV_PROXY=1` を渡す。Node の `fetch`（RSS と埋め込み）と、pi の子プロセスの両方がプロキシを通る。

### 冷却状態の保存

`RoutedLlm` は呼び出しのたびに `data/model_health.json` を読んで、他のプロセスが記録した冷却を取り込む。冷却を足すときは、ロックの中で読んで合わせ、遅い方の時刻を残して書く。明けた記録は読むときに捨てる。モックの実行は保存しない。

### プロセス間ロック

`withFileLock(path, fn)` は `<path>.lock` を排他作成（`O_EXCL`）して同期関数を実行する。持ち主が落ちて残ったロックは 30 秒で奪い、5 秒取れなければ失敗する。`facet_stats.json` の更新（`updateStats`）と `model_health.json` の更新に使う。`clusters.json` は丸ごと置き換えるだけで、書き込みは一時ファイルからの rename で原子的なので、ロックは要らない。`history.jsonl` と `vectors.jsonl` は 1 行ずつ追記するだけである。

### 埋め込みの流量制限

`withLimits(embedder, limiter)` が、OpenRouter の埋め込みをモデル呼び出しと同じ `openrouter` の枠に入れる。埋め込みには代わりのモデルが無いので、`max_wait_ms` を超えても失敗させずに待つ。

### 実モデルの代わりに使う検証

実モデルは課金や混雑で結果が揺れ、CI から呼べない。そこで、実モデルを呼ぶ経路の外側（子プロセス、pi の modelRegistry、HTTP）だけを偽物に差し替え、ハーネスのコードはそのまま通す。

| 経路 | 偽物 | 確かめること |
|---|---|---|
| CLI → `PiCliLlm` → pi の子プロセス | `tests/fixtures/fake-pi.ts`（`PI_BIN` で差し替え） | pi を隔離するフラグがすべて付く。許可リスト外の環境変数（例 `GITHUB_TOKEN`）が渡らない。402 で切り替え、冷却がファイルに残り、次のプロセスでは失敗したモデルを呼ばない。429 の `retry-after` の秒数だけ冷却する。pi が無ければ再試行せず `run_failed` |
| pi 拡張 → `PiRegistryLlm` → `ctx.modelRegistry` | 偽の modelRegistry | ツールが契約どおりの結果を返す。503 で切り替える。principal `agent` が記録される |
| `OpenRouterEmbedder` → `/embeddings` | ローカルの HTTP サーバ | Bearer 認証。index 順に並べ直す。同時実行数の制限が埋め込みにも効く |
| コンテナと egress | 実際の compose（CI の `container` ジョブ） | 非 root・読み取り専用・capability 0・`data/` の外へは書けない・RBAC。OpenRouter にはプロキシ経由で届き、他のホストと直接の通信は届かない |

CI（`.github/workflows/ci.yml`）は Node 24 と 26 で型検査とテストを回し、イメージを組んで `scripts/ci-container-check.sh` を実行する。このスクリプトは使い捨ての `BRAINSTORM_DATA` を使うので、手元で回しても `./data` の履歴を汚さない。

### 残る前提

- pi が `OPENROUTER_API_KEY` と `HTTPS_PROXY` を読むこと（偽 pi では確かめられない）。実鍵で `docker compose run --rm brainstorm run` を 1 回回して確かめる。
- `NODE_USE_ENV_PROXY` は Node 24.5 以降が必要。イメージは `node:24` の最新を使う。

## S8. コスト最適化と性能（2026-12-18）

`node scripts/bench.ts 200 4`（モック LLM・ハッシュ埋め込み、200 run・4 並行）で測った。数字はこのマシンでの 1 回の値で、傾向を見るためのもの。

| 指標 | 変更前 | 変更後 |
|---|---:|---:|
| 200 run の所要時間 | 45.4 秒 | 10.7 秒 |
| 1 run の時間（最初の 1/4 → 最後の 1/4） | 42 → 434 ms | 11 → 112 ms |
| 1 run あたりのモデル呼び出し | 6.12 | 5.78 |
| 1 run あたりの埋め込み呼び出し | 生成モデル数（＋再発散） | 1（＋再発散） |
| 200 run 後の `vectors.jsonl` | 32 MB | 18 MB |

### 性能

CPU プロファイルでは、変更前の時間の 60% がコサイン類似度、31% が JSONL の読み直しと解析だった。

- **差分読み込み（`JsonlTail`）:** `history.jsonl` と `vectors.jsonl` を、前回読んだ位置から先だけ読んで解析する。ファイルが縮んだり置き換わったりしたら読み直す。他のプロセスの追記も拾う。
- **クラスタの差分更新（`LeaderClusters`）:** 貪欲リーダー法はリーダーが動かないので、新しい案だけを足せば全点で計算し直したのと同じ結果になる。run のたびに履歴全体を再クラスタリングするのをやめた。
- **内積で比べる（`unitSimilarity`）:** 埋め込みは L2 正規化済みなので、コサインのノルム計算を省く。
- **共有索引から保存済みを外す（`InFlightIndex`）:** loop の共有索引には実行中の run の案だけを置き、保存し終えたら外す。ゲートは毎回、履歴を差分で読み直す。以前は保存済みの案を履歴と共有索引で二重に比べていた。
- **ベクトルの丸め:** 保存時に小数 6 桁に丸める。

残る時間のほとんどは、類似度ゲートでの履歴全体との比較（履歴の件数に比例）である。並びを型付き配列にしても 15% 以内しか変わらなかったので、手を入れていない。さらに速くするなら、近似最近傍探索か `history_window` を使う。

### コスト

- **埋め込みをまとめる:** 生成モデルの出力を 1 回の埋め込み呼び出しにまとめる。`embedding.provider: openrouter`（有料）のときの呼び出し数が、生成モデルの数から 1 になる。モデルごとにゲートを通すのと結果は同じ。
- **意味のない採点を省く:** 候補が `top_k` 以下なら、採点しても選出は変わらない（全件が選ばれ、ワイルドカードの残りも無い）。そのときは採点の呼び出しを省き、推定スコアは null にする。軸への報酬は 0 にする（候補が少ない＝飽和した組み合わせ）。`selection.skip_scoring_when_all_selected: false` で元に戻せる。
- **呼び出せないものは再試行しない:** pi が見つからないとき（`ENOENT`）と予算切れは、待っても直らないので再試行しない。

構造化（自由記述 → JSON）の呼び出しを生成モデルをまたいでまとめる案は採らなかった。仕様の「自由記述で生成し、別ステップで構造化する」は守れるが、出力が長くなり、`max_tokens`（4000）で途中で切れる恐れがある。

## S9. rootless podman での実機確認と修正（2026-12-18）

利用者が `podman-compose run --rm brainstorm run` を実行したところ、次の 2 つで失敗した。

| 症状 | 原因 | 修正 |
|---|---|---|
| `spawn pi ENOENT` | 検証用に `INSTALL_PI=0` で組んだイメージが、同じタグ `harness-storming:local` で残っていた。compose はタグがあれば組み直さない | compose のイメージ名を `BRAINSTORM_IMAGE` で変えられるようにし、CI と `ci-container-check.sh` は `harness-storming:ci` を使う。CLI は実モデルの run の前に pi の有無を確かめる（`environment`、終了コード 5） |
| `EACCES: /app/data/history.jsonl` | rootless podman はコンテナの uid 1000 をホストの subuid に写すので、ホストの `data/` に書けない | `compose.podman.yaml`（`userns_mode: keep-id`、pod なし）。CLI はモデルを呼ぶ前にデータディレクトリに書けるか確かめる |

直したあと、ダミーの鍵で同じコマンドを通した。

- pi が見つかり、`OPENROUTER_API_KEY` を読み、`egress-proxy` を通って OpenRouter に届いた（プロキシのログに `openrouter.ai:443 allowed`）。OpenRouter はダミーの鍵に 401 を返した。これで「pi が `OPENROUTER_API_KEY` と `HTTPS_PROXY` を読む」という前提が確かめられた。
- 結果は、ホストの利用者の権限で使い捨ての `BRAINSTORM_DATA` に書かれた。
- `COMPOSE="podman-compose -f compose.yaml -f compose.podman.yaml" scripts/ci-container-check.sh` もすべて通った。

途中でわかったこと:

- Node の権限モデルは子プロセスの node（pi）にも引き継がれる。pi は `--no-skills` でも上位ディレクトリの `.agents/skills` と `.git` を探すので、その 2 つのパスだけ読ませる。CLI の pi の有無の確認も権限モデルに阻まれるので、entrypoint が pi の実体のパスを `PI_BIN` に入れ、そのパッケージだけを読めるようにする。
- 401（鍵の誤り）は、どのモデルでも同じ鍵を使うので、切替も再試行もせずに止める（`AuthFailedError`）。以前は 1 モデルにつき 3 回呼んでいた。
- pi のエラーメッセージから、Node が出す定型の警告（SecurityWarning）を除く。

ほかに、検証の後始末の不備が 2 つあった。どちらも直した。

- 最初の版の `ci-container-check.sh` が、リポジトリの `data/` を 777 にし、ダミーの `secrets/openrouter_api_key` を残していた。`data/` は 755 に戻し、ダミーの鍵は消した。今のスクリプトは、使い捨ての data とダミーの鍵（`OPENROUTER_KEY_FILE`）だけを使う。

## S10. ollama での実機確認（2026-12-18）

既定設定（`ollama/qwen3:8b`、`think: false`、RTX 4070 Ti）で、テーマ「地方の公共交通」の run を 1 回と、loop を 4 run 回した。

### 動いたこと

- run は 1 回約 1 分（59 秒）。loop は 4 run で 3 分 25 秒、モデル呼び出しは 1 run あたり 3 回（生成・構造化・採点）で、失敗と切替は 0。
- 進捗表示、選出、次の一手の表示は設計どおり。

### 見つけた問題: hash 埋め込みでは類似度ゲートが効かない

最初の run では、15 案がすべて類似度ゲートを通った。中身は「風景付き乗車券」「風景写真付き乗車券」「伝説付き乗車券」「物語付き乗車券」のような言い換えが多い。同じ生成結果の 105 組の類似度を、2 つの埋め込みで比べた。

| 埋め込み | 最小 | 中央値 | 最大 | 0.82 以上の組 |
|---|---:|---:|---:|---:|
| `hash`（2/3-gram、512 次元） | -0.07 | 0.09 | 0.58 | 0 |
| ollama `bge-m3` | 0.48 | 0.60 | 0.94 | 5（すべて乗車券の言い換え） |

hash は文字の並びしか見ないので、言い換えを見分けられない。閾値 0.82 では一度も棄却しない。`bge-m3` なら同じ閾値で言い換えだけを棄却する。

直したこと:

- 既定の埋め込みを `provider: ollama`、`model: bge-m3` にした。事前確認（`ollamaProblem`）は埋め込みモデルも確かめるので、pull していなければ `ollama pull bge-m3` を案内して止まる。
- `--mock` は、設定によらず hash を使う。モックはモデルを一切呼ばない約束で、オフラインのテストと CI はこれに頼る。
- `clusters.threshold` を 0.6 から 0.75 に上げた。bge-m3 では同じテーマの無関係な案どうしでも 0.5〜0.65 になり、0.6 では半分の組が同じクラスタに入る。
- 偽 ollama に `/api/embed` を足し、既定設定の run が埋め込みも ollama の `bge-m3` に 1 回にまとめて送ることを確かめる。pi 経路のテストは自分の設定で hash を指定する（ollama が無い CI でも通る。`OLLAMA_BASE_URL` を届かない先にして全テストが通ることを確かめた）。

直したあとの loop（4 run）では、類似で棄却した案が 4 → 8 → 6 → 9 件と、履歴が溜まるにつれて増えた。生成 60 件のうち 27 件を棄却し、9 つの飽和クラスタ（「地域別期限券」など）が次の run の禁止パターンに入った。

埋め込み器を変えると、`vectors.jsonl` の以前の案とは比べない（埋め込み器ごとに分けて比べるため）。hash で溜めた履歴は、bge-m3 の run からは反発の対象にならない。

### 残る問題（今回は直していない）

- **成立条件チェックが素通りになる。** S11 で直した。
- **発散軸の対象をそのまま繰り返す。** S11 で who は具体的な人になった。制約軸（例「個人データを一切保持しない」）が案にほとんど表れない点は残る。
- **採点の幅が狭い。** 実現性 0.6/0.7、インパクト 0.5/0.6 にほぼ固まり、総合点の差は新規性（類似度から計算）でほぼ決まる。
- **案の質は小さいモデルの限界が大きい。** `think: true` やより大きいモデルとの比較はまだしていない。

## S11. 構造化と成立条件の改善（2026-12-19）

S10 の「成立条件チェックが素通りになる」を直した。S10 と同じ 4 つの発散軸とシードで、生成と構造化だけを qwen3:8b で回して比べた（1 条件 1 回、15 案ずつ）。

| | 変更前 | ラベル行＋モデルで構造化 | ラベル行＋コードで構造化（採用） |
|---|---:|---:|---:|
| 案の数 | 60 | 59 | 49〜55 |
| cost が分類名だけ（「時間」「心理的コスト」など） | 20 | 0 | 0 |
| 1 生成あたりのモデル呼び出し | 2 | 2 | 1 |

### 原因

- 生成プロンプトは「誰のどのコストをどう減らすか」を文章に織り込ませるだけで、qwen3:8b はほとんど書かなかった。発散軸の制約「導入・運用コストゼロ」を、減らすコストと取り違えた案も多かった（cost が「ゼロ」）。
- 構造化のモデルは、書かれていない who / cost を「非利用者」「時間」のような一般語で埋めた（プロンプトは推測を禁じている）。
- ラベル行を書かせたあとも、構造化のモデルは案を重複させ（15 案から 17 件）、ラベル名を値に混ぜ、長い出力は `max_tokens` で途切れて JSON が壊れた。

### 直したこと

- `generate.md` と `critic.md` は、1 案ごとに `### 案名`・本文・`誰の:`・`どのコスト:`・`どう:`・`型:` で書かせる。「どのコスト」は対象の人がいま負っている負担で、導入費用でも発散軸の制約でもないと明記した。分類名だけを書かないこと、対象をその中の誰かまで絞ることも求める。
- 構造化は、その形で書かれていれば `parseLabeledIdeas`（`generator.ts`）がコードで読み取る。モデルは呼ばない。ラベルが無い値は空のままにし、成立条件で落とす。見出しが 1 つも無い出力だけを、これまでどおり `structure.md` でモデルに構造化させる。仕様 §2-3 の「自由記述で生成し、別ステップで構造化する」は保っている（構造化の段がモデルでなくなっただけ）。
- `checkViability()` は、cost が分類名だけ（「時間」「心理的コスト」「時間・金銭」「ゼロ」など）なら欠けているとみなす。チェックは固定のままで、設定では外せない。
- 最初の版はプロンプトに具体例（「梅雨どきに干し柿を仕込む山間の農家」）を入れたが、例が案に漏れた（「梅雨期にバスが運行を停止した山間の観光客」「岩手の田舎で梅雨時期」）。例を消し、「どこで・いつ・どんな事情か」のように形だけを示した。

### 通しの結果

S10 と同じテーマで loop を 4 run 回した（埋め込みは bge-m3）。

| | S10（直す前） | S11 |
|---|---:|---:|
| 所要時間 | 3 分 25 秒 | 2 分 46 秒 |
| モデル呼び出し | 12 | 9（critic 1 回を含む） |
| 生成 → 類似ゲート通過 → 選出 | 60 → 33 → 16 | 71 → 30 → 16 |

選出案の who / cost の例:「地方の中小企業の経理担当者 / 通勤交通費の精算にかかる時間と書類作成の負担（月に 3 日は精算に費やす）」「地域の小学生とその保護者 / バスの時刻表を探す手間と、誤った時刻に合わせた待機時間」。

### 残る問題

- **生成モデルが同じ案を繰り返す。** 15 案のうち同じ見出しが 2〜10 件重なる呼び出しがある（変更前の文章形式でも起きていた）。類似度ゲートが同じ run の中の重複も落とすので、結果には残らない。`repeat_penalty: 1.2`・`presence_penalty: 1.5`・1 回 8 案を 6 回ずつ試したが、ユニークな案 1 件あたりの時間は 2.15〜2.26 秒でほぼ変わらず、設定は足していない。
