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
- `pi` CLI と、使うモデルのプロバイダ認証（既定設定は OpenRouter の無料モデル）
  - 確認: `pi auth check --provider openrouter`

## セットアップ

```bash
git clone https://github.com/ysktl/herness-storming.git
cd herness-storming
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
node src/cli.ts run --run-id my-run-01    # run_id を指定（シードと軸の抽選を再現できる）
node src/cli.ts run --offline             # RSS を使わず静的シードだけで実行
node src/cli.ts run --json                # 結果を JSON で出力
```

出力例:

```text
run_id: live-cli-1
seeds: [rss:news-nhk] 台風13号 影響は長時間続く … | [statistics] 公立小中学校の教員の多くが月 45 時間超の時間外勤務
facets: 副業で小規模に事業を回す個人 / 共有・相互扶助に置き換える / 人口 5,000 人未満の地域 / 反転（前提や主客を逆にする）
ideas: 15 generated, 0 repelled, 0 not viable

子育てタスク共有カレンダー  (live-cli-1:7)
  …
  誰の: 子育て中の事業主と非子育て層 / どのコスト: 時間 / どう: …
  total 0.69  novelty 0.59  feasibility 0.70  impact 0.80  maxSim 0.22

[WILDCARD] 互い天候緩衡貯蓄サークル  (live-cli-1:2)
  …
```

無料モデルでは 1 回の実行に数分かかります。進行状況は標準エラーに表示されます。

### 採否をつける

選ばれた案は `pending` で保存されます。良い案を `accept` すると、その実行で使われた発散軸が次回から選ばれやすくなります。

```bash
node src/cli.ts review live-cli-1:7 accept
node src/cli.ts review live-cli-1:2 reject
```

### 履歴と飽和クラスタを見る

```bash
node src/cli.ts history --limit 5     # 直近の実行と選出案
node src/cli.ts clusters --refresh    # よく出る型（次回の禁止パターン）
```

### pi の中で使う

```bash
pi -e .pi/extensions/brainstorm/index.ts
```

pi の中で次のコマンドが使えます。エージェントからは `brainstorm` ツールとして呼べます。

| コマンド | 内容 |
|---|---|
| `/brainstorm [テーマ] [--run-id ID] [--mock] [--offline]` | パイプラインを実行し、結果を表示する |
| `/brainstorm-review <idea_id> accept\|reject` | 採否を記録する |

このプロジェクトを pi で信頼済みにすると、`.pi/extensions/` から自動で読み込まれます。

pi 拡張から実行すると `temperature` と `max_tokens` が設定どおりに効きます。CLI はモデル既定値になるため、出力上限の小さいモデルは拡張から使ってください。

## 設定

設定は `config/` の 3 ファイルです。読み込み時に検証され、誤りがあればファイル名と項目名つきで止まります。

| ファイル | 内容 |
|---|---|
| `config/harness.yaml` | 生成・批評・採点に使うモデル、temperature、類似度閾値、選出数、埋め込み方式 |
| `config/facets.yaml` | 4 つの発散軸の候補と事前重み |
| `config/seeds.yaml` | 外部シードのソース（`list` / `tuple` / `rss`）と重み |

よく変える項目:

| 項目 | 既定 | 意味 |
|---|---|---|
| `generator_models` | 無料モデル 2 つ | 生成に使う pi のモデル ID（`provider/model`）。複数指定で異種モデル生成 |
| `temperature` | 0.9 | 1.2 を超える値は拒否されます。多様性はシードと軸で稼ぎます |
| `similarity_threshold` | 0.82 | 過去案との類似度がこれ以上なら捨てる |
| `min_candidates` | 6 | 残った案がこれ未満なら、既出案を避けるよう追加で発散させる |
| `selection.top_k` / `wildcards` | 3 / 1 | 残す案の数 |
| `embedding.provider` | `hash` | `hash`（ローカル、API 不要）または `openrouter`（意味的な類似を検出、クレジットが必要） |

モデル ID は `pi --list-models <検索語>` で確認できます。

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

- 同じ `run_id` なら同じシードが選ばれます（RSS を使わない場合）。発散軸はその時点の `facet_stats.json` にも左右されます。
- RSS の見出しは取得した本文ごと `history.jsonl` に残ります。`--replay-seeds <run_id>` でその実行と同じシードを使って再実行できます。

## トラブルシューティング

| 症状 | 対処 |
|---|---|
| `402 … requires more credits` | モデルのクレジット不足。`generator_models` を `:free` のモデルに変えるか、クレジットを追加する |
| `429 … rate-limited upstream` | 無料モデルの混雑。時間をおくか別モデルに変える。失敗したモデルは記録され、他のモデルで実行は続く |
| `Response was truncated` | モデルの出力上限。`ideas_per_model` を減らすか、pi 拡張から実行して `max_tokens` を効かせる |
| `seed source … unavailable` | RSS 取得に失敗。静的シードで自動的に代替される |
| `all generator models failed` | すべてのモデルが失敗。ログは `history.jsonl` に残る。`pi auth check` で認証を確認する |

## 開発

```bash
npm test            # 単体・パイプラインテスト（モック、ネットワーク不要）
npm run typecheck   # 型検査
```

## ライセンス

WTFPL
