# pi Auto-Brainstorming Harness — コーディング計画

元仕様: [`pi_auto_brainstorming_harness_claude_code_spec.md`](../pi_auto_brainstorming_harness_claude_code_spec.md)

## 0. 既存環境の確認結果（仕様 §5-1）

| 項目 | 結果 | 実装への影響 |
|---|---|---|
| リポジトリ | 仕様書と LICENSE のみ（新規） | 仕様 §3 の構成をリポジトリ直下に作る |
| ランタイム | Node.js v26（TS の型ストリップ実行が標準） | ビルド無しで `node src/cli.ts` を直接実行。テストは `node --test` |
| pi | `pi` 1.8.0（`@earendil-works/pi-coding-agent`） | 拡張 API（`registerCommand` / `registerTool` / `ctx.modelRegistry.complete`）と print モード（`pi -p`）の 2 経路で統合 |
| 認証 | pi に `openrouter` の API キーのみ。既定モデルはクレジット不足で 402 | 既定の生成モデルは OpenRouter の `:free` 系。`max_tokens` を明示できる拡張経路を推奨 |
| 埋め込み | pi のモデルカタログに埋め込みモデル無し | 当初の既定はローカルのハッシュ埋め込み。現在の既定は ollama の `bge-m3`（[S10](security-throughput-plan.md#s10-ollama-での実機確認2026-12-18)）。OpenRouter `/embeddings` も設定で選択可 |

## 1. 技術方針

- **言語**: TypeScript（erasable syntax のみ。enum / namespace / パラメータプロパティを使わない）。
- **依存**: 実行時は `yaml` のみ。開発時は `typescript` と `@types/node`（`tsc --noEmit` で型検査）。
- **pi への依存はアダプタに閉じ込める**: コア（`src/harness`, `src/layers`, `src/storage`）は `LlmClient` / `Embedder` インターフェースだけを見る。pi 固有コードは `src/adapters/` と `.pi/extensions/` に置く。
- **境界でだけ検証する**: YAML 設定と LLM 出力（JSON）は読み込み時に検証・正規化し、内部では型を信頼する。

## 2. ディレクトリ構成

```text
.
├── CLAUDE.md                        # Claude Code 向けコンテキスト（要約と参照先）
├── config/{facets,seeds,harness}.yaml
├── src/
│   ├── cli.ts                       # CLI エントリ: run / review / history / clusters
│   ├── harness/
│   │   ├── types.ts                 # ドメイン型（Seed, FacetDraw, Idea, Scores, RunRecord …）
│   │   ├── config.ts                # YAML 読み込み＋検証
│   │   ├── rng.ts                   # run_id → 決定論的 PRNG
│   │   ├── state.ts                 # ステージ遷移・リトライ・エラー記録
│   │   └── runner.ts                # 4 層パイプラインのオーケストレータ
│   ├── layers/
│   │   ├── seed_sampler.ts          # 外部シード層
│   │   ├── facet_sampler.ts         # 空間分割層（バンディット重み込み）
│   │   ├── generator.ts             # 自由記述発散 → JSON 構造化 / critic 再発散
│   │   ├── repulsion.ts             # 埋め込み・コサイン類似度ゲート・飽和クラスタ抽出
│   │   └── evaluator.ts             # 成立条件チェック・Scorer・top_k＋Wildcard 選出
│   ├── adapters/
│   │   ├── llm.ts                   # LlmClient: mock / pi サブプロセス
│   │   ├── ollama.ts                # LlmClient / Embedder: ollama の HTTP 直呼びと、ollama/ と pi の振り分け
│   │   ├── router.ts                # 自動切替（RoutedLlm）と呼び出しの積み重ね（buildLlmStack）
│   │   ├── ratelimit.ts             # provider ごとの rpm・同時数と呼び出し予算
│   │   └── embedder.ts              # Embedder: hash / openrouter
│   ├── agent/
│   │   ├── contract.ts              # エージェント向け結果契約（brainstorm.*.v1）とエラー型
│   │   ├── usecases.ts              # 入力検証と brainstorm / search / get / review のユースケース
│   │   └── tools.ts                 # プロトコル非依存のツール定義（pi・CLI・将来の MCP が共有）
│   ├── prompts/{generate,structure,critic,evaluate,constraint}.md
│   └── storage/history.ts           # JSONL 永続化・ベクトル索引・バンディット統計
├── .pi/extensions/brainstorm/index.ts  # pi 拡張: /brainstorm コマンドと src/agent/tools.ts のツール群
├── data/                            # 実行時生成（history.jsonl, vectors.jsonl, clusters.json, facet_stats.json）
└── tests/*.test.ts
```

仕様の `prompts/structure.md` は追加分。仕様 §2-3「自由記述で生成し、別ステップで JSON 構造化する」を実現するため。

## 3. データスキーマ

### 3.1 `data/history.jsonl`（追記専用イベントログ）

```jsonc
// type: "run" — 1 実行 1 行
{
  "type": "run", "run_id": "…", "ts": "ISO8601", "theme": "…|null",
  "seeds":  [{ "source": "rss:nhk", "kind": "headline", "text": "…" }],
  "facets": { "target": "…", "intervention": "…", "constraint": "…", "operator": "…", "anti_patterns": ["…"] },
  "config_digest": "…",           // 閾値・モデル等のスナップショット
  "ideas": [{
    "idea_id": "<run_id>:<n>",
    "model": "openrouter/…",
    "idea": { "title": "…", "summary": "…", "mechanism": "…",
              "who": "…", "cost": "…", "how": "…", "tags": ["…"], "free_text": "…" },
    "max_similarity": 0.41,       // 履歴（過去の run）との最大類似度。同じ run の他の案は含めない
    "constraint_violation": "…",  // reject_reason が constraint のときだけ。どこが制約を破るか
    "scores": { "novelty": 0.0-1.0, "feasibility": …, "impact": …, "total": … } | null,
    "is_wildcard": false,
    "status": "pending" | "accepted" | "rejected",
    "reject_reason": "similarity" | "viability" | "constraint" | "not_selected" | null
  }],
  "errors": [{ "stage": "generate", "message": "…" }]
}
// type: "review" — 人手の採否。読み込み時に run の status を上書き
{ "type": "review", "idea_id": "…", "status": "accepted" | "rejected", "ts": "…" }
```

- 選出アイデア（top_k＋wildcard）は `pending`、選外・ゲート棄却は `rejected`（理由付き）で全件残す。棄却案も反発対象にするため。
- `vectors.jsonl`: `{ idea_id, embedder, vector }`。埋め込み器ごとに分けて比較する（次元・空間が異なるため）。
- `clusters.json`: 飽和クラスタのキャッシュ `{ embedder, built_at, clusters: [{ label, size, centroid_idea_ids }] }`。
- `facet_stats.json`: 軸値ごとの `{ trials, reward }`。

## 4. モジュール設計

### 4.1 PRNG（`rng.ts`）
- `run_id` 文字列を cyrb128 でハッシュし sfc32 に与える。`next()/int()/pick()/weightedPick()/sampleWeighted(k)`。
- 同じ `run_id` と同じ設定・統計なら同じシード・軸が選ばれる。ステージごとに `rng.fork("facets")` で独立ストリームを派生させ、片方のステージ変更が他方の抽選をずらさないようにする。

### 4.2 外部シード層（`seed_sampler.ts`）
- `seeds.yaml` のソースを重み付きで k 件（既定 2）非復元抽出。ソース種別:
  - `list`: 辞書見出し語・異業種フロー・統計ファクト・特許/論文の要旨断片など静的リスト。
  - `tuple`: 地域×規模×規制×障害モードのような次元の直積から 1 つ組み立てる。
  - `rss`: RSS/Atom を取得し、項目を PRNG で選ぶ。取得失敗・`--offline` 時は静的ソースへ縮退。
- 取得した本文はログに丸ごと残すので、RSS の内容が変わっても監査・再現（`--replay-seeds`）できる。
- エコーチェンバー防止: シードは外部ソースからのみ採る。自己生成アイデアをシードに使う経路は作らない。

### 4.3 空間分割層（`facet_sampler.ts`）
- 4 軸（target / intervention / constraint / operator）を軸ごとに独立に `weightedPick`。
- 実効重み = `base_weight × bandit_multiplier`。`bandit_multiplier = 2·(reward+1)/(trials+2)`（未試行は 1.0）。`[0.25, 4]` にクランプし、特定の値に固定されないようにする。
- `anti_patterns` = 設定の静的リスト ∪ 飽和クラスタ上位 `top_m` のラベル。

### 4.4 生成・反発層（`generator.ts`, `repulsion.ts`）
1. `generate.md` で自由記述の発散（背景・メカニズムまで書かせる）。1 案ごとに `### <title>`・本文・`Who:`/`Cost:`/`How:`/`Type:` のラベル行で書かせる。モデルは `generator_models` の全件を順に使う（異種モデル生成）。
2. 構造化。ラベル行の形で書かれていれば `parseLabeledIdeas` がコードで読み取り、モデルを呼ばない。ラベルが無い値は空のまま（成立条件で落ちる）。見出しが 1 つも無い出力だけを `structure.md` でモデルに JSON 配列へ構造化させる。コードフェンスや前置きが混じっても配列部分を抜き出して検証する。
3. 埋め込みを作り、履歴索引（同じ埋め込み器の全件、または `history_window` 件）と、今回すでに通過した候補の両方に対して最大コサイン類似度を計算。`similarity_threshold`（0.82）以上は `rejected/similarity`。記録する `max_similarity` と新規性の計算には、履歴だけとの最大類似度を使う（同じ run の先の案を含めると、先に生成された案ほど新規に見える）。
4. 制約チェック（`selection.check_constraint`）: ゲートと成立条件を通った案ごとに、発散軸の制約を破るかを `constraint.md` で 1 回の呼び出しで問う（ollama では思考を有効にする）。破る案は `rejected/constraint` とし、どこが破るかを `constraint_violation` に残す。呼び出しが失敗したら記録して落とさずに進める。
5. 通過候補が `min_candidates` 未満なら `critic.md` で再発散（既出候補と禁止タグを渡す）。最大 `critic_rounds` 回。
6. 飽和クラスタ: 履歴ベクトルを貪欲リーダー法でクラスタリング（`cluster_threshold`）。サイズ `min_cluster_size` 以上を飽和とみなし、最も代表的なアイデアのタイトルと頻出タグをラベルにする。実行後に再計算して `clusters.json` を更新。

### 4.5 評価・記録層（`evaluator.ts`, `history.ts`）
- **成立条件チェック（固定・必須）**: `who`（誰の）・`cost`（どのコストを）・`how`（どう減らすか）がすべて非空でなければ `rejected/viability`。`cost` が "time"・"psychological cost"・"time and money" のような分類名だけなら空とみなす。LLM 評価の前に機械的に弾く。
- **Scorer**: `evaluate.md` で novelty / feasibility / impact を 0–1 で採点。novelty は LLM 値と `1 - max_similarity`（履歴との類似度）の平均。`total = Σ weight_i · score_i`（重みは `harness.yaml`）。
- **選出**: `total` 上位 `top_k` 件。残りから「novelty が最も高く、かつ top_k との最大類似度が最も低い」1 件を wildcard（`wildcards` 件）にする。同点は idea_id 順で決定論的に解決。
- **記録**: run イベントを追記し、ベクトルを索引へ追加し、軸統計を更新（trials+1、reward += 選出 top_k の平均 total）。`review accept` で該当 run の軸値に reward +1（同じ案の再 accept では二重加算しない）。
- **再現性の範囲**: シードは `run_id` だけで決まる（オフライン時。RSS は取得内容をログに残し `--replay-seeds` で再利用）。軸は `run_id` とその時点のバンディット統計で決まる。

### 4.6 実行制御（`state.ts`, `runner.ts`）
- ステージ: `seed → facet → generate → gate → critic → evaluate → store`。各 LLM 呼び出しは `withRetry`（指数バックオフ、`retries` 回）。
- 1 モデルの失敗は `errors` に記録して他モデルで続行。全モデル失敗なら実行を失敗として記録し非ゼロ終了。
- `runBrainstorm(options, deps)` は `deps = { llm(modelId), embedder, store, fetch, now }` を注入で受け、テストではモック一式を渡す。

### 4.7 LLM／埋め込みアダプタ
| 実装 | 用途 |
|---|---|
| `MockLlm` | テスト・`--mock`。プロンプト中の `<!-- step: … -->` マーカーで役割を判定し、シードと軸から決定論的に案を作る |
| `PiCliLlm` | CLI 実行時。`pi -p --model <id> --no-tools --no-session --no-extensions …` にプロンプトを stdin で渡す |
| `PiRegistryLlm` | pi 拡張内。`ctx.modelRegistry.complete()` を `temperature` と `maxTokens` 付きで呼ぶ |
| `OllamaLlm` | `ollama/` で始まるモデル ID。ollama の `/api/chat` を HTTP で直接呼ぶ（pi を通さない）。`ProviderSwitchLlm` が `ollama/` とそれ以外（pi）を振り分ける |
| `OllamaEmbedder` | 既定の埋め込み（`bge-m3`）。`/api/embed` に 1 回にまとめて送る |
| `HashEmbedder` | `--mock` とテスト。正規化した英単語の 1/2-gram を 512 次元へ符号付きハッシュし L2 正規化（言い換えは見分けない） |
| `OpenRouterEmbedder` | `harness.yaml` で選択。`/api/v1/embeddings` を呼ぶ。キーは pi の認証（拡張では `getApiKeyForProvider`、CLI では `pi auth print-api-key`） |

### 4.8 pi 統合
- `.pi/extensions/brainstorm/index.ts`:
  - `/brainstorm [theme] [--run-id X] [--mock] [--offline]` コマンド: パイプラインを実行し結果を通知・メッセージとして表示。
  - ツール `brainstorm` / `search_ideas` / `get_idea` / `review_idea`: 定義は `src/agent/tools.ts`。結果は JSON 契約（`docs/ai-adoption-plan.md`）。
  - `/brainstorm-review <idea_id> accept|reject [理由]`。
- 拡張は pi の型パッケージに依存しないよう最小の構造型をローカル定義する（ローカルに型パッケージが無くても `tsc` が通る）。
- CLI: `node src/cli.ts run [--theme T] [--constraint C]... [--audience A] [--run-id X] [--mock] [--offline] [--replay-seeds]`, `search`, `show`, `review [--reason]`, `history`, `clusters`。エージェント向けの契約は `docs/ai-adoption-plan.md`。

## 5. 実装順序（仕様 §5 に対応）

1. 設定 YAML・型・スキーマ（§5-2）
2. `rng.ts`・シード／軸サンプラーと再現性テスト（§5-3）
3. 埋め込み・類似度ゲート・クラスタ抽出とテスト（§5-4）
4. プロンプト・生成器・評価器・ランナー・ストレージ・CLI・pi 拡張（§5-5）
5. 検証（§5-6）

## 6. 検証計画

| 対象 | 方法 |
|---|---|
| PRNG 再現性 | 同一 `run_id` で同一系列・同一シード・同一軸。異なる `run_id` で異なる軸組（統計的に） |
| 類似度ゲート | 同一文は 1.0 で弾かれる、無関係文は通る、閾値境界 |
| 飽和クラスタ | 類似案を多数入れると上位クラスタとして返る |
| Wildcard | top_k と重複しない・novelty 最大の候補が選ばれる・候補不足時の挙動 |
| 成立条件 | who/cost/how の欠落案が評価前に棄却される |
| パイプライン（モック） | 異なる `run_id` 5 回で軸・シード・選出アイデアが重複しない。既出アイデアを履歴に注入すると同一案が `rejected/similarity` になる |
| 実モデル | `node src/cli.ts run`（pi 経由・無料モデル）を 1 回通しで実行し、`history.jsonl` を確認 |
| pi 拡張 | `pi -e .pi/extensions/brainstorm/index.ts -p "/brainstorm --mock"` で読み込みとコマンド実行を確認 |
| 型 | `npx tsc --noEmit` |

## 7. ガードレールの実装箇所

- temperature: `harness.yaml` の既定 0.9、上限 1.2 を超える値は設定読み込みで拒否。多様性はシードと軸抽選で稼ぐ。
- 成立条件の最小スキーマ: `evaluator.ts` の `checkViability()`。設定で無効化できないようにする。
- エコーチェンバー防止: シード層は外部ソース専用。オンライン時は毎回 `min_live_seeds` 件以上を RSS（実時間で変わるソース）から採る。

## 8. 検証結果（2026-12-18）

| 項目 | 結果 |
|---|---|
| `npm test` | 34 件すべて成功（PRNG 再現性・サンプラー・類似度ゲート・クラスタ・Wildcard・成立条件・パイプライン） |
| `npm run typecheck` | エラーなし |
| pi 拡張（`pi -p -e … "/brainstorm"`、実モデル） | 29 案生成 → top 3 ＋ wildcard 1 を選出。約 6 分（無料モデル） |
| CLI（`node src/cli.ts run`、pi サブプロセス、RSS シードあり） | NHK RSS をシードに 15 案 → 4 件選出。`openrouter/free` は出力上限で打ち切られ、`errors` に記録して続行 |

既知の制約: CLI 経路は pi の CLI が temperature / max_tokens を受け付けないためモデル既定値になる。出力上限の小さいモデルを使うときは pi 拡張経路で実行する。
