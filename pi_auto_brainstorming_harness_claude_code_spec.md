# pi Auto-Brainstorming Harness

`pi` を基盤とした、0 から完全自動でブレインストーミングを実行するハーネスプロジェクト。
`temperature` 依存の単純なランダム化ではなく、**外部シード・思考空間の直交サンプリング・履歴との反発（Repulsion）・発散/収束の分離**の 4 層パイプラインで毎回異なる高品質なアイデアを生成・蓄積する。

---

## 1. プロジェクト目標と設計原則

- **完全自動実行**: テーマや入力が最小限（または空）でも、外部シードと直交軸の組み合わせで毎回異なる探索を行う。
- **再現性と非決定性の両立**: `run_id` をシードにした PRNG で軸・外部シードを抽選し、ログから任意の実行を再現・監査可能にする。
- **モード崩壊の回避**: 過去生成ログ・棄却案のベクトル類似度チェックと、飽和クラスタのネガティブ・リスト化で既出案を弾く。
- **発散と収束の分離**: 自由記述での大量発散 → 重複排除 → スコアリング（＋Wildcard 枠）→ 構造化保存の順で処理する。

---

## 2. 4 層パイプライン設計

```text
[1. 外部シード層]  ── RSS/ニュース・異分野文献・統計・制約のランダム抽出
        │
        ▼
[2. 空間分割層]    ── 発散軸（対象・介入・制約・思考オペレータ）の直交サンプリング
        │
        ▼
[3. 生成・反発層]  ── 複数パス/異種モデル生成 ＋ 埋め込み類似度ゲート（Exclusion）
        │
        ▼
[4. 評価・記録層]  ── 新規性/実現性/インパクト評価 ＋ Wildcard 選出 ＋ 履歴/重み更新
```

### 各層の責務
1. **外部シード層 (`seeds`)**:
   - 内部事前分布の固定を避けるため、毎回異質なアンカーを注入する。
   - ソース例: ニュース RSS、公的統計、特許・論文要旨、辞書見出し語、異業種フロー。
   - 構造化タプル（例: 地域・規模・規制・障害モード）もランダム抽出対象に含める。
2. **空間分割層 (`facets`)**:
   - 1 プロンプトで複数案を出すことによる言い換えを防ぐため、次元ごとに独立抽選する。
   - 軸の例: `target`（極端なエッジケース/非利用者）、`intervention`（事前防止/事後精算/摩擦追加）、`constraint`（オフライン前提/ゼロコスト/法改正後）、`operator`（反転/除去/異分野転用/時間圧縮）。
3. **生成・反発層 (`generate` / `repulsion`)**:
   - 自由記述で背景・メカニズムを生成し、別ステップで JSON 構造化する。
   - 過去全案（または直近 N 件・棄却案）の埋め込みベクトルとコサイン類似度を計算し、閾値（初期値 `0.82`）超過を破棄。
   - 過去案をクラスタリングし、飽和した型（例: SaaS 化、ポイント還元、AI チャット化）を禁止タグとして渡す。
4. **評価・記録層 (`evaluate` / `store`)**:
   - Generator / Critic（多様性チェック） / Scorer を分離。
   - 上位 `top_k` 件に加え、あえて外した `wildcard` 枠を 1 件残す。
   - 採否ログを保存し、当たりやすい軸の重み付け（バンディット的更新）に活用する。

---

## 3. 推奨ディレクトリ構成

`pi` 基盤のハーネスとして、以下のように責務を分離する（言語・ランタイムは既存環境に合わせて調整すること）。

```text
pi-brainstorm-harness/
├── CLAUDE.md                 # 本ドキュメント（Claude Code 向けコンテキスト）
├── config/
│   ├── facets.yaml           # 発散軸（target / intervention / constraint / operator）の定義
│   ├── seeds.yaml            # 外部シードソースとサンプリング重み
│   └── harness.yaml          # 類似度閾値・モデル構成・temperature・top_k/wildcard 設定
├── src/
│   ├── harness/
│   │   ├── runner.ts / .py   # pi 上で 4 層パイプラインを回すオーケストレータ
│   │   ├── rng.ts / .py      # run_id ベースの決定論的 PRNG
│   │   └── state.ts / .py    # 実行状態・リトライ・エラー制御
│   ├── layers/
│   │   ├── seed_sampler.ts / .py
│   │   ├── facet_sampler.ts / .py
│   │   ├── generator.ts / .py
│   │   ├── repulsion.ts / .py   # 埋め込み生成・コサイン類似度ゲート・クラスタ抽出
│   │   └── evaluator.ts / .py   # Scorer + Wildcard 選出
│   ├── prompts/
│   │   ├── generate.md       # 自由記述での発散用プロンプト
│   │   ├── critic.md         # 多様性不足時の追加生成トリガ用
│   │   └── evaluate.md       # 新規性・実現性・成立条件チェック用
│   └── storage/
│       └── history.ts / .py  # ベクトル DB / SQLite / JSONL への永続化
├── data/
│   ├── history.jsonl         # 実行ログ・アイデア・採否・使用シード/軸の記録
│   └── clusters.json         # 飽和クラスタ（ネガティブ・リスト）キャッシュ
└── tests/
    └── pipeline.test.*       # RNG 再現性・類似度ゲート・Wildcard 選出の単体テスト
```

---

## 4. 最小実装フロー（疑似コード）

```text
run_id = uuid()
rng = seeded_rng(run_id)

seeds = sample_external_seeds(rng, k=2)
facets = {
    "target": rng.weighted_choice(FACETS.target),
    "intervention": rng.weighted_choice(FACETS.intervention),
    "constraint": rng.weighted_choice(FACETS.constraint),
    "operator": rng.weighted_choice(FACETS.operator),
    "anti_patterns": fetch_saturated_clusters(top_m=5),
}

candidates = []
for model in CONFIG.generator_models:
    raw = generate_ideas(model, seeds, facets, n=15, temperature=CONFIG.temperature)
    for idea in raw:
        vec = embed(idea.summary)
        if max_similarity(vec, history_index) < CONFIG.similarity_threshold:
            candidates.append({idea, vec, model})

if len(candidates) < CONFIG.min_candidates:
    candidates += run_critic_diverge(candidates, facets, anti_patterns=facets.anti_patterns)

selected = rank_with_wildcard(candidates, top_k=3, wildcards=1)
save_run_log(run_id, seeds, facets, selected)
```

---

## 5. Claude Code への実装指示（ステップバイステップ）

このプロジェクトを実装する際は、以下の順で進めること。

1. **既存環境の確認**: カレントディレクトリの言語・パッケージマネージャ・`pi` ハーネスの呼び出し規約・利用可能な API キー/ローカルモデルを確認する。
2. **設定ファイルとデータスキーマの定義**:
   - `config/facets.yaml`, `config/harness.yaml`, `config/seeds.yaml` を作成。
   - `run_id`, `seeds`, `facets`, `idea`（自由記述＋構造化メタデータ）, `scores`, `is_wildcard`, `status`（pending/accepted/rejected）を持つログスキーマを定義。
3. **シード・軸サンプラーと PRNG の実装**:
   - 同じ `run_id` を渡せば同じシード・軸が選ばれる決定論的 PRNG を実装し、単体テストを書く。
4. **反発層（Repulsion）の実装**:
   - 埋め込みクライアントとコサイン類似度フィルタを実装。初期テスト用にモック埋め込みでも動くようにする。
   - 飽和クラスタをネガティブ・リストとして返す仕組みを用意。
5. **生成・評価ループと `pi` 統合**:
   - `pi` の拡張/ツール/コマンドとしてパイプラインを実行できるエントリポイントを実装。
   - 自由記述での生成 → 構造化 → 類似度ゲート → スコアリング＋Wildcard 選出を通しで動かす。
6. **検証**:
   - 異なる `run_id` で複数回実行し、軸・シード・最終アイデアが重複しないことを確認。
   - 意図的に同じアイデアを履歴へ入れた状態で、類似度ゲートが正しく弾くことを確認。

---

## 6. 運用上の注意点（ガードレール）

- **`temperature` を上げすぎない**: 文法崩壊や造語が増えるため中〜高めに留め、多様性は外部シードと軸抽選で稼ぐ。
- **成立条件の最小スキーマは固定**: 「誰の・どのコストを・どう減らすか」だけは評価時に必須チェックし、ランダムなゴミ案の量産を防ぐ。
- **エコーチェンバー防止**: 自己生成したアイデアだけを次回シードに混ぜず、必ず外部ソース由来シードを定期投入する。