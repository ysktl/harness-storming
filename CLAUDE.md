# pi Auto-Brainstorming Harness

pi を基盤に、外部シード → 発散軸の直交サンプリング → 生成と履歴への反発 → 評価・記録の 4 層でブレインストーミングを全自動実行するハーネス。

- 仕様: `pi_auto_brainstorming_harness_claude_code_spec.md`
- 設計と実装計画: `docs/plan.md`

## 実行

```bash
npm install
npm test                                    # node --test（モック LLM・偽 pi・偽 OpenRouter・ハッシュ埋め込み、ネットワーク不要）
scripts/ci-container-check.sh               # compose のサンドボックスと egress（使い捨て data を使う）
npm run typecheck                           # tsc --noEmit
node src/cli.ts run --mock --offline        # オフライン通し実行
node src/cli.ts run [--theme T] [--run-id ID]   # 実モデル（既定は ollama/qwen3:14b と埋め込み bge-m3。ollama serve と ollama pull が要る）
node src/cli.ts review <idea_id> accept|reject [--reason R]
node src/cli.ts search [--query Q] [--json] / show <idea_id> [--json]
node src/cli.ts triage [--run-id latest] / report [--out F] / run --brief briefs/example.yaml
node src/cli.ts loop [--runs N] [--duration 30m] [--concurrency C] [--max-calls N]   # 量産
docker compose run --rm brainstorm-offline   # 最小権限コンテナ（compose.yaml）。rootless podman は -f compose.podman.yaml を重ねる
pi -e .pi/extensions/brainstorm/index.ts    # pi 内で /brainstorm, /brainstorm-review, brainstorm / search_ideas / get_idea / review_idea ツール
```

## 構成と約束事

- Node 24+ の型ストリップで `.ts` を直接実行する。erasable syntax のみ（enum / namespace / パラメータプロパティ禁止）。import は `.ts` 拡張子付き。
- コア（`src/harness`, `src/layers`, `src/storage`）は `LlmClient` / `Embedder` インターフェースだけに依存する。pi 固有コードは `src/adapters/llm.ts`（`PiCliLlm`）と `.pi/extensions/brainstorm/`（`PiRegistryLlm`）に閉じる。
- 既定のモデルはローカルの ollama。モデル ID が `ollama/` で始まると `ProviderSwitchLlm` が `OllamaLlm`（`src/adapters/ollama.ts`、HTTP 直呼び）へ、それ以外を pi へ振り分ける。CLI と pi 拡張の両方で同じ。テストは既定設定のモデルに頼らず、要るモデルを自分で設定する（pi 経路は `--root` / `BRAINSTORM_ROOT` の設定ルート、ollama 経路は偽 ollama サーバ）。
- エージェント向けツールは `src/agent/`（`contract.ts` の結果契約、`request.ts` の入力検証、`usecases.ts` と `loop.ts` の処理、`tools.ts` の定義）。pi 拡張と CLI は薄く包むだけ。結果の形を壊す変更をしたら `SCHEMAS` の版を上げる。
- 人間向けの表示と対話は `src/ui/`（`format.ts` 整形、`triage.ts` 仕分け、`report.ts` HTML、`progress.ts` 進捗）。入力は `src/agent/contract.ts` の結果契約で、処理はユースケース層を呼ぶ。`--json` の出力には使わない。設計は `docs/human-interface-plan.md`。
- モデル呼び出しは `RoutedLlm`（自動切替）→ `RateLimitedLlm`（provider ごとの rpm・同時数と呼び出し予算）→ 実体の順に重ねる（`src/adapters/router.ts` の `buildLlmStack`）。コアに切替や流量制限を入れない。設計は `docs/security-throughput-plan.md`。
- 権限は `config/rbac.yaml` と `src/agent/authz.ts`。書き込み（run・loop・review）はユースケース層で `authorize` し、読み取りは各入口で確かめる。pi のツールは principal `agent` で動く。新しい入口やツールを足したら権限の確認も足す。
- 埋め込みの既定は ollama の `bge-m3`。`--mock`（CLI と pi 拡張）は設定によらず `HashEmbedder` を使い、モデルを一切呼ばない。`similarity_threshold` と `clusters.threshold` は埋め込み器ごとに意味が違う（hash は英単語の 1/2-gram で、言い換えでも 0.6 未満。bge-m3 は同じテーマの無関係な案でも 0.5〜0.7）。
- `PiCliLlm` は子プロセスに許可リストの環境変数だけを渡す（`childEnv`）。偽 pi（`tests/fixtures/fake-pi.ts`）の制御用変数は許可リストを通るよう `PI_` で始める。
- コンテナ内では Node の権限モデルが pi にも引き継がれる。pi に要る読み書きは `docker/entrypoint.sh` で足す。検証用に pi なしのイメージを組むときは `harness-storming:local` を上書きしない（`harness-storming:ci` を使う）。
- `facet_stats.json` と `model_health.json` の読み書きは `withFileLock` の中で行う（`updateStats` / `mergeModelHealth`）。`loadStats` → `saveStats` を直接つながない。
- 設定（`config/*.yaml`）と LLM 出力の検証は境界（`config.ts`, `generator.ts` の `parseLabeledIdeas`/`extractJsonArray`/`normalizeIdea`）でだけ行う。`generate.md`・`critic.md` のラベル行（`### `・`Who:`・`Cost:`・`How:`・`Type:`）は `parseLabeledIdeas` と `MockLlm` が読むので、変えるなら 3 つを揃える。
- ハーネスの入出力は英語に統一する（プロンプト・`config/*.yaml`・シード・LLM 出力・CLI/HTML の表示・テストのデータ）。日本語の文字列を入れない。`evaluator.ts` の分類名だけのコスト判定も英語の語で見る。
- プロンプトは `src/prompts/*.md`。先頭の `<!-- step: … -->` マーカーは `MockLlm` が役割判定に使うので消さない。
- `HistoryStore.loadRuns()` などは解析済みの記録を使い回す（`JsonlTail`）。返ってきた run や idea を変更しない。性能は `node scripts/bench.ts` で測る。
- `data/` は実行時生成物（gitignore）。`history.jsonl` は追記専用で、`review` イベントを読み込み時に畳み込む。
- 成立条件（who / cost / how）チェックは `evaluator.ts` の `checkViability()` で固定。設定で外せるようにしない。
- 発散軸の制約チェック（`checkConstraint`、`selection.check_constraint`）は採点と別の呼び出しで、ollama では思考を有効にする（`LlmOptions.think`）。採点に混ぜたり思考を切ったりすると qwen3:14b は違反を見つけない（`docs/security-throughput-plan.md` の S13）。
- 新規性と記録する `max_similarity` は履歴だけとの類似度（`historySimilarity`）を使う。同じ run の先の案を含めると、先に生成された案ほど新規に見える。
- temperature は設定読み込み時に 1.2 を上限として拒否する。多様性はシードと軸で稼ぐ。
