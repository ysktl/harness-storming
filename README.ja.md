# pi Auto-Brainstorming Harness

[pi](https://github.com/earendil-works) を基盤に、テーマなしでも毎回違うアイデアを自動で出し続けるブレインストーミング・ハーネスです。

temperature を上げてランダムにするのではなく、次の 4 層で多様性を作ります。

1. **外部シード**: ニュース RSS・統計・異業種の仕組みなどから、毎回ちがう「発想の手がかり」を取り込む。
2. **発散軸の抽選**: 対象・介入の型・制約・思考オペレータの 4 軸を独立に抽選し、探索する方向を決める。
3. **生成と反発**: 複数モデルで自由に発散させ、過去の案と似すぎた案を捨てる。よく出る型は禁止パターンとして次回に渡す。
4. **評価と記録**: 「誰の・どのコストを・どう減らすか」が揃った案だけを採点し、上位 3 件と、あえて外した Wildcard 1 件を残す。

設計の詳細は [docs/plan.md](docs/plan.md)、元の仕様は [pi_auto_brainstorming_harness_claude_code_spec.md](pi_auto_brainstorming_harness_claude_code_spec.md) を参照してください。

## 必要なもの

- Node.js 24 以上（`.ts` を直接実行します）
- [ollama](https://ollama.com) と、生成に使うモデルと埋め込みモデル（既定設定は `qwen3:14b` と `bge-m3`。VRAM 12GB に収まります。VRAM 8GB ならモデルを `ollama/qwen3:8b` にしてください）
  - 用意: `ollama pull qwen3:14b && ollama pull bge-m3`。確認: `ollama list`
- クラウドのモデル（`openrouter/...` など）を使う場合だけ、`pi` CLI とそのプロバイダ認証（確認: `pi auth check --provider openrouter`）

## セットアップ

```bash
git clone https://github.com/ysktl/harness-storming.git
cd harness-storming
npm install
```

まずネットワークもモデルも使わないモック実行で動作を確認できます。

```bash
node src/cli.ts run --mock --offline
```

## 使い方

### CLI で実行する

```bash
node src/cli.ts run                       # 完全自動（テーマなし）
node src/cli.ts run --theme "地方の移動"    # テーマを指定
node src/cli.ts run --run-id my-run-01    # run_id を指定（既存の run_id なら保存済みの結果を返す）
node src/cli.ts run --offline             # RSS を使わず静的シードだけで実行
node src/cli.ts run --json                # 結果を JSON で出力（スキーマ brainstorm.run.v1）

# 必須条件と想定利用者を生成モデルに渡す
node src/cli.ts run --theme "地方の移動" \
  --constraint "スマホ不要" --constraint "予算10万円以内" \
  --audience "一人暮らしの高齢者"

# 繰り返し使う依頼は YAML のブリーフにしておく（キーは brainstorm ツールと同じ）
node src/cli.ts run --brief briefs/example.yaml
```

ブリーフを使うときは、コマンドラインのフラグが優先されます。`--constraint` はブリーフの制約に追加されます。例は [briefs/example.yaml](briefs/example.yaml) を参照してください。

出力例:

```text
run en-1  2026-12-19 01:37   theme: public transit in rural areas
  seeds         [rss:news-bbc-world] … | [structured-tuple] region=remote island / scale=a team of 10 / …
  axes          target … / intervention … / constraint zero cost to build and run / operator …
  generated 15 → rejected as similar 0 / missing who/cost/how 0 / breaks constraint 0 / selected 4

 1. Shared Bus Rides via Community Loan  en-1:0  pending
    A community-based loan system allows neighbors to borrow a bus for shared trips to the nearest town.
    Who   A farmer in a remote village who needs to travel once a month to sell produce …
    Cost  The farmer pays in time and effort, by spending an hour every few months helping another neighbor …
    How   The system reduces the cost of transportation by distributing the burden among the community …
    est. 0.70 (novelty 0.70, feasibility 0.80, impact 0.60)  similarity to past 0.00

 W. [wildcard] Modular Transit Hubs Built from Recycled Materials  en-1:12  pending
    …

Next steps:
  node src/cli.ts triage --run-id en-1    # triage the selected ideas
  node src/cli.ts report --run-id en-1    # view as HTML
```

ハーネスは英語で動きます（プロンプト・発散軸・シード・出力はすべて英語）。スコアは採点モデルによる推定値です。ローカルの qwen3:14b（RTX 4070 Ti 相当）で 1 回の実行は約 1 分半（うち約 30 秒が制約チェック）、クラウドの無料モデルでは数分かかります。進行状況は標準エラーに表示され、端末では `[3/5 generate] … (1:42)` のように段階の番号と経過時間が出ます。

### 案の ID

案は `9de84901:7`（run ID の先頭と案の番号）のような短縮 ID で表示されます。どのコマンドも、完全な ID、run ID の一意な前方一致、直近の run を指す `latest:<番号>` を受け付けます。`search`・`triage`・`report` の `--run-id` も前方一致と `latest` を使えます。

### 採否をつける

選ばれた案は `pending` で保存されます。良い案を `accept` すると、その実行で使われた発散軸が次回から選ばれやすくなります。

```bash
node src/cli.ts triage                     # 未レビューの案を順に仕分ける
node src/cli.ts triage --run-id latest     # 直近の run だけ
node src/cli.ts review 9de84901:7 accept --reason "小さく試せる"   # 1 件ずつ記録する
```

`triage` は案を 1 件ずつ表示します。`a`（accept）か `r`（reject）を押すと理由を尋ねられます（空 Enter で省略）。`s` で飛ばし、`d` でシード・発散軸・採点の内訳を表示し、`q` で終了します。判断はその場で保存されるので、途中でやめても失われません。判断を変えたいときは、もう一度 `review` します。

### 履歴と飽和クラスタを見る

```bash
node src/cli.ts history --limit 5     # 直近の実行と選出案
node src/cli.ts clusters --refresh    # よく出る型（次回の禁止パターン）
node src/cli.ts search --query "育児" --min-score 0.6   # 過去の案を検索（モデルは呼ばない）
node src/cli.ts show latest:7         # 案の全文・シード・発散軸・採点・採否の記録
```

### HTML で共有する

```bash
node src/cli.ts report                       # 全履歴 → data/reports/brainstorm-<日時>.html
node src/cli.ts report --run-id latest       # 1 run だけ
node src/cli.ts report --out ideas.html      # 出力先を指定
```

レポートは外部リソースに依存しない 1 つの HTML ファイルなので、オフラインで開いたり人に渡したりできます。キーワードと状態で絞り込む欄と、各案の `review` コマンドをコピーするボタンがあります。レポートを作っても履歴は変わりません。

`search` は既定で `pending` と `accepted` の案だけを返します。棄却された候補も見るときは `--status rejected` を加えます。

### 量産する（`loop`）

ブレストは質より量なので、`loop` で run を続けて回します。複数の run を並行に回し、最初に当たった停止条件で止まります。

```bash
node src/cli.ts loop --runs 50 --concurrency 3          # 50 run を 3 並行で
node src/cli.ts loop --duration 30m --max-calls 400     # 30 分か 400 回のモデル呼び出しで止める
node src/cli.ts loop --runs 20 --theme "地域交通" --mock --offline
```

- 実行中の run どうしでも反発がかかるので、並行に回しても同じ案は選ばれません。
- 1 run の中でも、生成モデルを並列に呼びます。
- 停止条件は `--runs`、`--duration`、呼び出し予算（`--max-calls`、既定は `loop.max_calls`）、run の連続失敗（`loop.max_consecutive_failures`）、1 時間あたりの run 数の上限です。Ctrl-C を 1 回押すと新しい run を始めなくなり、もう 1 回押すと実行中の run も中断します。
- run の名前は `<loop_id>-001`、`<loop_id>-002` … です。結果はいつもどおり `triage` と `report` で仕分けます。
- `loop` には `loop` 権限が要ります（既定では `admin` だけ）。エージェントのツールにはありません。

### `--json` でスクリプトから使う

`run`・`loop`・`search`・`show`・`review` は `--json` を受け付けます。このとき標準出力には JSON が 1 つだけ出て、進行状況は標準エラーに出ます。JSON には版付きの `schema`（`brainstorm.run.v1`・`brainstorm.loop.v1`・`brainstorm.search.v1`・`brainstorm.idea.v1`・`brainstorm.review.v1`）が入ります。失敗時は `brainstorm.error.v1` を出します。

```json
{ "schema": "brainstorm.error.v1", "error": { "code": "not_found", "message": "unknown idea_id: nope:0 …", "field": "idea_id" } }
```

| 終了コード | 意味 | エラーコード |
|---:|---|---|
| 0 | 成功 | |
| 1 | 実行の失敗・キャンセル | `run_failed`, `aborted` |
| 2 | 入力の誤り、またはこの版で扱えない条件 | `invalid_input`, `unsupported_option` |
| 3 | 存在しない ID、または別条件での `run_id` の再利用 | `not_found`, `run_id_conflict` |
| 4 | `config/rbac.yaml` で許可されていない、または 1 時間あたりの run 数の上限に達した | `forbidden`, `quota_exceeded` |
| 5 | データディレクトリに書けない、または pi が無い。モデルを呼ぶ前に確かめる | `environment` |

出力のスコアは採点モデルによる推定値で、測定値ではありません。

### pi の中で使う

```bash
pi -e .pi/extensions/brainstorm/index.ts
```

pi の中で次のコマンドが使えます。

| コマンド | 内容 |
|---|---|
| `/brainstorm [テーマ] [--run-id ID] [--mock] [--offline]` | パイプラインを実行し、結果を表示する |
| `/brainstorm-review <idea_id> accept\|reject [理由]` | 採否を記録する |
| `/brainstorm-triage [run]` | 未レビューの案をダイアログで 1 件ずつ仕分ける |
| `/brainstorm-search <キーワード>` | 過去の案を検索する |
| `/brainstorm-show <idea_id>` | 1 件の案を来歴付きで表示する |

エージェントからは次のツールを呼べます。どれも CLI の `--json` と同じ JSON を返し、エラーは `brainstorm.error.v1` として返します。

| ツール | 副作用 | 内容 |
|---|---|---|
| `brainstorm` | モデルを呼び、履歴に追記する | 案を生成する。`theme`・`constraints`・`audience`・`run_id`・`offline` を受け付ける。`goals` や `idea_count` など未対応の条件は無視せずエラーにする |
| `search_ideas` | なし | キーワード・テーマ・タグ・状態・スコア下限・run で過去の案を絞り込む（ページング付き） |
| `get_idea` | なし | 1 件の案を来歴と採否の記録つきで取得する |
| `review_idea` | 履歴に追記する | 利用者の accept / reject を任意の理由つきで記録する |

ツール定義は `src/agent/tools.ts` にあり pi に依存しないので、他のエージェント実行環境からも再利用できます。

このプロジェクトを pi で信頼済みにすると、`.pi/extensions/` から自動で読み込まれます。

`ollama/` のモデルは CLI からも pi 拡張からも ollama を直接呼ぶので、`temperature` と `max_tokens` が設定どおりに効きます。pi 経由のモデルは、CLI ではモデル既定値になります（拡張からなら効きます）。

## 設定

設定は `config/` の 4 ファイルです。読み込み時に検証され、誤りがあればファイル名と項目名つきで止まります。

| ファイル | 内容 |
|---|---|
| `config/harness.yaml` | 生成・批評・採点に使うモデル、temperature、類似度閾値、選出数、埋め込み方式 |
| `config/facets.yaml` | 4 つの発散軸の候補と事前重み |
| `config/seeds.yaml` | 外部シードのソース（`list` / `tuple` / `rss`）と重み |
| `config/rbac.yaml` | 役割、principal、1 時間あたりの run 数の上限 |

よく変える項目:

| 項目 | 既定 | 意味 |
|---|---|---|
| `generator_models` | `ollama/qwen3:14b` | 生成に使うモデル ID（`provider/model`）。`ollama/<名前>` はローカルの ollama、それ以外は pi 経由。複数指定で異種モデル生成 |
| `temperature` | 0.9 | 1.2 を超える値は拒否されます。多様性はシードと軸で稼ぎます |
| `similarity_threshold` | 0.82 | 過去案との類似度がこれ以上なら捨てる。値は `bge-m3` 向け。埋め込み器を変えたら合わせ直す |
| `min_candidates` | 6 | 残った案がこれ未満なら、既出案を避けるよう追加で発散させる |
| `selection.top_k` / `wildcards` | 3 / 1 | 残す案の数 |
| `selection.check_constraint` | `true` | 採点の前にモデルを 1 回（ollama では思考を有効にして）呼び、発散軸の制約を破る案を理由付きで落とす。時間を節約するなら `false` |
| `embedding.provider` | `ollama` | `ollama`（`embedding.model` の `bge-m3` で言い換えを検出。pull しておく）、`hash`（モデル不要。言い換えどうしでも 0.6 未満になり、類似ゲートはほぼ効かない。`--mock` は常にこれを使う）、`openrouter`（クレジットが必要） |
| `ollama.base_url` / `num_ctx` / `think` | `http://127.0.0.1:11434` / `8192` / `false` | ollama の接続先（環境変数 `OLLAMA_BASE_URL` が優先）、文脈長、思考の有無。qwen3 は思考を切ると数倍速い |

| `routing.fallback_models` | なし | モデルが失敗したときや冷却中に、順に試すモデル。クラウドへ逃がすなら pi のモデル ID を書く |
| `rate_limits.providers` | `ollama`: 同時 1、`openrouter`: 毎分 20 回・同時 4 | provider ごとの呼び出しの上限 |
| `loop.concurrency` / `max_calls` | `1` / `300` | `loop` の既定値 |

ollama のモデル名は `ollama list`、pi のモデル ID は `pi --list-models <検索語>` で確認できます。

## セキュリティと権限

設計は [`docs/security-throughput-plan.md`](docs/security-throughput-plan.md) にあります。

**モデルの自動切替。** モデルの呼び出しが 429（レート制限）、402（残高不足）、404（モデルが無い）、5xx やタイムアウトで失敗すると、そのモデルをしばらく冷却し（`routing.cooldown_ms`、またはサーバーの `retry-after`）、`routing.fallback_models` の次のモデルで呼び直します。案には実際に応答したモデルが記録され、失敗は run の警告に残ります。それ以外の失敗では、別のモデルで呼び直しません。

**レート制限。** provider ごとに、呼び出しを毎分 `rpm` 回、同時に `concurrency` 個までに抑えます。枠が空くまでの待ちが `rate_limits.max_wait_ms` を超えるなら、待たずに別のモデルへ切り替えます。`loop` では呼び出し予算で総数も抑えます。

**役割（RBAC）。** `config/rbac.yaml` で principal を役割に、役割を権限に対応づけます。

| 権限 | できること |
|---|---|
| `read` | `search`・`show`・`history`・`clusters`、ツール `search_ideas`・`get_idea` |
| `report` | `report` |
| `review` | `review`・`triage`、ツール `review_idea` |
| `run` | `run`、ツール `brainstorm` |
| `loop` | `loop` |

モデルが呼ぶ pi のツールは、常に principal `agent`（既定では役割 `operator`、1 時間に 10 run まで）として動きます。CLI と pi のスラッシュコマンドは `$BRAINSTORM_PRINCIPAL`、なければ OS のユーザ名として動きます。一覧に無い名前は `default` の役割になり、ローカル利用向けに `admin` にしてあります。run と採否には principal が `actor` として記録されます。principal は起動した側が名乗るもので、認証はしません。共有のマシンでは `default` を `viewer` にし、起動設定で `BRAINSTORM_PRINCIPAL` を固定してください。

**コンテナのサンドボックス。** `compose.yaml` は、非 root のユーザ、読み取り専用のルート FS、Linux capability なし、`no-new-privileges`、プロセス数・メモリ・CPU の上限で CLI を動かします。書けるのは `data/` だけで（`BRAINSTORM_DATA` で別のディレクトリにできます）、`config/` は読み取り専用でマウントし、API キーは secret ファイルから渡します。アプリのコンテナは外に出られない内部ネットワークにだけいて、外向き通信は `egress-proxy` を通ります。通すのは `EGRESS_ALLOW`（既定は `openrouter.ai` とホストの ollama）と `config/seeds.yaml` の RSS のホストだけで、判断はすべてログに残ります。コンテナの中では Node の権限モデルで、読めるのをアプリと pi のパッケージに、書けるのを `data/` と一時的なホームに絞ります。pi も同じ制限を引き継ぎます。pi の子プロセスには許可リストの環境変数だけを渡すので、ホストにある他の認証情報は渡りません。

```bash
mkdir -p secrets && printf %s "$OPENROUTER_API_KEY" > secrets/openrouter_api_key
docker compose build
docker compose run --rm brainstorm loop --runs 20 --concurrency 3
docker compose run --rm brainstorm-offline        # ネットワーク無しでモック実行
```

rootless podman では `compose.podman.yaml` も重ねます。rootless podman はコンテナの uid をホストの別の uid に写すので、これが無いとコンテナから `data/` に書けません。上書きファイルは、ホストの利用者の uid をそのままコンテナに写します（root にはなりません）。

```bash
podman-compose -f compose.yaml -f compose.podman.yaml build brainstorm
podman-compose -f compose.yaml -f compose.podman.yaml run --rm brainstorm run
```

以前の版で pod が作られている場合は、最初に一度 `podman-compose down` を実行してください。

**コンテナから ollama を使う。** ollama はホストで動かし（GPU をコンテナに渡しません）、コンテナからは `egress-proxy` を通して `host.docker.internal:11434` を呼びます（ポートは `OLLAMA_PORT` で変えられます）。ホストの ollama が `127.0.0.1` だけで待ち受けていると、コンテナからは届きません（`cannot reach ollama`）。ブリッジから届くアドレスでも待ち受けさせてください。例えば `sudo systemctl edit ollama` で `Environment="OLLAMA_HOST=0.0.0.0:11434"` を足し、`sudo systemctl restart ollama` します。`0.0.0.0` は LAN にも開くので、必要ならファイアウォールで絞るか、ホストの特定のアドレスを指定します。OpenRouter を使わないなら secret は空のファイルで構いません（`mkdir -p secrets && touch secrets/openrouter_api_key`）。

冷却状態は `data/model_health.json` に保存されるので、402 を返したモデルは後のプロセスでも避けます。`facet_stats.json` の更新はロックするので、複数の `loop` プロセスで同じ履歴を使えます。

イメージは npm から pi を入れます。pi は `OPENROUTER_API_KEY` を読み、プロキシを通って外に出ます（ダミーの鍵で、`egress-proxy` 経由で OpenRouter が 401 を返すことを確かめました）。モックだけで使うなら `--build-arg INSTALL_PI=0` でビルドし、pi 入りのイメージを上書きしないよう別のタグ（例 `harness-storming:ci`）を付けます。

## 保存されるデータ

実行結果は `data/` に保存されます（git 管理外）。

| ファイル | 内容 |
|---|---|
| `history.jsonl` | 実行ごとのシード・軸・全アイデア・スコア・採否。棄却理由（`similarity` / `viability` / `not_selected`）も残る |
| `vectors.jsonl` | 各アイデアの埋め込み。次回以降の類似度判定に使う |
| `clusters.json` | 飽和クラスタ（禁止パターン）のキャッシュ |
| `facet_stats.json` | 発散軸ごとの成績。抽選の重み付けに使う |

`data/` を消すと履歴なしの状態から始まります。別の履歴を使い分けたいときは `--data <dir>` を指定します。

## 再現と監査

- 成功済みの `run_id` を指定すると、モデルを呼ばずに保存済みの結果を返します。テーマ・必須条件・想定利用者が違う場合は `run_id_conflict` になります。
- 履歴が空の状態なら、同じ `run_id` で同じシードが選ばれます（RSS を使わない場合）。発散軸はその時点の `facet_stats.json` にも左右されます。
- RSS の見出しは取得した本文ごと `history.jsonl` に残ります。`--replay-seeds <run_id>` でその実行と同じシードを使って再実行できます。

## トラブルシューティング

| 症状 | 対処 |
|---|---|
| `402 … requires more credits` | モデルのクレジット不足。`routing.fallback_models` へ自動で切り替わる。そのモデルを使わないようにするには、`generator_models` を `:free` のモデルに変えるか、クレジットを追加する |
| `429 … rate-limited upstream` | 無料モデルの混雑。そのモデルを冷却し、次の代替モデルへ切り替わる。すべて冷却中なら待って再試行する |
| `error (environment): cannot write …/data/history.jsonl` | コンテナのユーザがデータディレクトリに書けない。rootless podman なら `-f compose.podman.yaml` を加える |
| `error (environment): cannot reach ollama` | ollama が動いていない。`ollama serve` で起動するか、`OLLAMA_BASE_URL` で接続先を指す |
| `error (environment): ollama does not have …` | モデルが pull されていない。表示された `ollama pull …` を実行する |
| `error (environment): pi was not found` | 設定に pi 経由のモデルがあるのに pi が無い（コンテナなら pi の入っていないイメージ。`docker compose build brainstorm` で作り直す） |
| `authentication failed … check the API key` | `secrets/openrouter_api_key` の鍵が誤っている。再試行もモデルの切替もせずに止まる |
| `error (forbidden)` / `error (quota_exceeded)` | principal に権限が無いか、1 時間あたりの run 数を使い切った。`config/rbac.yaml` を確認する |
| `Response was truncated` | モデルの出力上限。次の代替モデルへ切り替わる。起きないようにするには `ideas_per_model` を減らすか、pi 拡張から実行して `max_tokens` を効かせる |
| `timed out after 180s` / `still waiting for the model` | 無料モデルは `ideas_per_model` 件を書くのに数分かかることがある。時間切れのモデルは冷却して次の代替モデルへ切り替わり、再試行のたびに表示する。速くするには `ideas_per_model` を減らす。待てるなら `llm_timeout_ms` を上げる |
| `seed source … unavailable` | RSS 取得に失敗。静的シードで自動的に代替される |
| `all generator models failed` | すべてのモデルが失敗。ログは `history.jsonl` に残る。ollama なら `ollama ps` で GPU に載っているか、pi 経由なら `pi auth check` で認証を確認する |

## 開発

```bash
npm test            # 単体・パイプライン・擬似実機テスト（モック LLM・偽 pi・偽 OpenRouter。ネットワーク不要）
scripts/ci-container-check.sh   # docker compose でサンドボックスと egress を確かめる（COMPOSE=podman-compose でも可）
node scripts/bench.ts 200 4      # モックでの量産の性能計測（ネットワーク不要）
npm run typecheck   # 型検査
```

## ライセンス

WTFPL
