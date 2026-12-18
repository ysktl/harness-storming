# 人間向けインターフェース設計

## 実装状況（2026-12-18）

H1〜H7 をすべて実装した。

| 項目 | 実装 |
|---|---|
| H1 短縮 ID | `resolveIdeaRef` / `resolveRunRef`（`src/agent/usecases.ts`）。表示は `makeShortener`（`src/ui/format.ts`）で、ほかの run と区別できるまで 8 文字から伸ばす |
| H2 仕分け | `src/ui/triage.ts`。CLI は `triage`、pi は `/brainstorm-triage`（`select` と `input`） |
| H3 表示整形 | `src/ui/format.ts`。`run` `show` `search` `review` と pi のコマンドが共有する |
| H4 HTML レポート | `src/ui/report.ts`。CLI の `report` |
| H5 ブリーフ | CLI の `run --brief`。例は `briefs/example.yaml` |
| H6 進捗 | `src/ui/progress.ts`。段階は 5 つ（シード・発散軸・生成・評価・保存）で、critic は生成の番号で「再発散」と表示する |
| H7 pi コマンド | `/brainstorm-triage`・`/brainstorm-search`・`/brainstorm-show` を追加。`/brainstorm` と `/brainstorm-review` も共通の整形を使う |

pi の `/brainstorm-triage` はダイアログを使うので、対話 UI のない print モードでは使えない旨を表示する。ダイアログでの仕分け（`dialogDecider`）は自動テストがなく、pi の対話画面でまだ動かしていない。仕分けの本体（`triage()`）は CLI と共通で、テスト済み。

## 目的

エージェント向けには、版付きの JSON 契約とツール（`docs/ai-adoption-plan.md`）を整えた。人間がこのハーネスを使う場面では、別の点が課題になる。読みやすさ、入力の手間、溜まった案の仕分け、人に見せる手段である。

この設計では、人間が次の流れを手作業のコピー＆ペーストなしで回せるようにする。

> 実行する → 結果を読む → 仕分ける（採否と理由）→ 後で探す・見せる

新しい処理系は作らない。人間向けの画面も、エージェントと同じユースケース層（`src/agent/usecases.ts`）と結果契約の上に表示層を載せるだけにする。

## 利用場面

| 場面 | 今の手順 | 困りごと |
|---|---|---|
| A. 実行して結果を読む | `run` の出力を端末で読む | 1 行にラベルと値が詰め込まれている。スコアが推定値であることが分からない。次に何をすればよいか書いていない |
| B. 溜まった案を仕分ける | `history` で ID を探し、`review <id> accept` を 1 件ずつ打つ | ID が `9de84901-4318-4d9e-8569-80a1b6157ae5:12` のように長く、コピー前提になる。未レビューの案がどれか一覧できない |
| C. 過去の案を探す・人に見せる | `search` / `show` | 端末の外へ持ち出せない。並べて比較しにくい |
| D. 同じ条件で繰り返し実行する | `--theme` `--constraint` `--audience` を毎回打つ | 長いコマンドを履歴から探すことになる |
| E. 待つ | 標準エラーに段階名が流れる | 全体のどこまで進んだか、何分経ったかが分からない |
| F. pi の中で使う | `/brainstorm`、`/brainstorm-review <id> accept` | ID の手打ちが必要。仕分けや検索のコマンドがない |

## 設計原則

1. **ロジックはエージェントと共有する。** 検索・取得・採否はユースケース層を呼ぶ。人間向けコードは整形と対話だけを持つ。
2. **常に次の一手を示す。** 実行・検索・仕分けの出力の最後に、続けて打てるコマンドを 1〜2 行で表示する。
3. **ID は短く、入力は省略できる。** 表示は短縮 ID にする。入力では完全 ID、一意な前方一致、直近 run の省略形を受け付ける。
4. **やり直せる。** 採否は追記なので、もう一度 review すれば上書きできる。対話の途中でやめても、それまでの記録は残る。
5. **推定値は推定値として見せる。** スコアには「推定」と書き、根拠（新規性・実現性・インパクトと過去案との類似度）を並べる。
6. **端末の作法を守る。** 色は TTY のときだけ付け、`NO_COLOR` を尊重する。`--json` の出力は変えない。対話は TTY でなくても標準入力から読めるようにして、テストとスクリプトで使えるようにする。
7. **サーバーを常駐させない。** 見せる手段は、外部リソースに依存しない静的 HTML ファイルにする。

## 機能

### H1. 短縮 ID と省略入力

- **表示:** `<run_id の先頭 8 文字>:<番号>`。例: `9de84901:12`。
- **入力として受け付ける形:**
  - 完全な `idea_id`
  - run_id の一意な前方一致と番号: `9de84901:12`
  - 直近の run: `latest:12`（`latest` は最新の run を指す）
- **曖昧なとき:** 前方一致が複数の run に当たる場合は `invalid_input` を返し、`details.candidates` に候補を入れる。
- **実装場所:** 解決はユースケース層（`get_idea`・`review_idea`）で行うので、エージェントも短縮 ID を使える。結果の `idea_id` は常に完全 ID を返し、契約は変えない。

### H2. 仕分けモード（`triage`）

```text
node src/cli.ts triage                 # 未レビュー（pending）の案を新しい順に
node src/cli.ts triage --run-id latest # 直近の run だけ
```

1 件ずつカードを表示し、1 キーで判断を受け付ける。

```text
[2/4] en-1:0  Shared Bus Rides via Community Loan      est. 0.70
  A community-based loan system allows neighbors to borrow a bus …
  Who: A farmer in a remote village … / Cost: an hour every few months … / How: …
  (a)ccept  (r)eject  (s)kip  (d)etail  (q)uit >
```

- `a` / `r` を押すと理由を尋ねる。空 Enter で理由なしにする。
- `d` を押すと、シード・発散軸・採点の内訳を表示してから同じ案に戻る。
- `q` または入力の終わり（EOF）で終了し、ここまでの件数をまとめて表示する。
- 記録は 1 件ごとに即時に追記する。途中でやめても失われない。
- pi では `/brainstorm-triage` が同じ流れを `ctx.ui.select` と `ctx.ui.input` で行う。

### H3. 読みやすい結果表示

`run`・`show`・`search` の人間向け出力（`--json` なし）を、カード形式に揃える。

```text
run en-1  2026-12-19 01:37   theme: public transit in rural areas
  seeds         [rss:news-bbc-world] … | [structured-tuple] region=remote island / …
  axes          target … / intervention … / constraint … / operator …
  generated 15 → rejected as similar 0 / missing who/cost/how 0 / selected 4

 1. Shared Bus Rides via Community Loan  en-1:0  pending
    A community-based loan system allows neighbors to borrow a bus for shared trips …
    Who   A farmer in a remote village who needs to travel once a month …
    Cost  The farmer pays in time and effort …
    How   The system reduces the cost of transportation by distributing the burden …
    est. 0.70 (novelty 0.70, feasibility 0.80, impact 0.60)  similarity to past 0.00

 W. [wildcard] …

Next steps:
  node src/cli.ts triage --run-id en-1    # triage the selected ideas
  node src/cli.ts report --run-id en-1    # view as HTML
```

- 表示は英語に統一する。当初は案の本文に合わせて日本語のラベルにしたが、2026-12-19 にハーネスの入出力をすべて英語にした（[S13](security-throughput-plan.md#s13-英語への統一と-qwen314b-への切り替え2026-12-19)）。
- 色を使えるときは、状態（pending・accepted・rejected）とワイルドカードに色を付ける。

### H4. HTML レポート（`report`）

```text
node src/cli.ts report                     # 全履歴 → data/reports/brainstorm-<日時>.html
node src/cli.ts report --run-id latest     # 1 run だけ
node src/cli.ts report --out ideas.html    # 出力先を指定
```

- 外部リソースに依存しない単一の HTML ファイルを書き、そのパスを表示する。
- run ごとに、シード・発散軸と選出案のカードを並べる。棄却された候補は折りたたんで置く。
- ページ内に、キーワードと状態で絞り込む欄を置く（インライン JS、通信なし）。
- 各カードに、短縮 ID と、採否を記録する CLI コマンドのコピーボタンを付ける。HTML 自体は履歴を書き換えない。
- ライト・ダークの両配色に対応し、スマートフォン幅でも横スクロールしないようにする。
- 案の本文はモデル出力なので、すべて HTML エスケープして埋め込む。

### H5. ブリーフファイル（`--brief`）

```yaml
# briefs/elderly-transport.yaml
theme: 地方の移動
constraints:
  - スマホ不要
  - 予算10万円以内
audience: 一人暮らしの高齢者
```

```text
node src/cli.ts run --brief briefs/elderly-transport.yaml
```

- 中身は `brainstorm` ツールの入力と同じキーにして、同じ検証を通す。未対応のキー（`goals` など）はエージェントと同じく `unsupported_option` になる。
- コマンドラインのフラグがブリーフの値より優先される。`--constraint` はブリーフの制約に追加する。

### H6. 進捗表示

- 標準エラーへの進捗を `[3/5 生成] model … 15 件中 13 件通過  (1:42)` の形にする。段階の番号と経過時間を表示する。
- TTY でないとき（ログに流すとき）は、今と同じ 1 行 1 イベントの形式にする。
- 段階の数は `seed → facet → generate → evaluate → store` を基本とし、critic は追加の段階として数える。

### H7. pi コマンドの拡充

| コマンド | 内容 |
|---|---|
| `/brainstorm [テーマ] …` | 既存。結果メッセージの末尾に H3 の「次の一手」を付ける |
| `/brainstorm-triage [run]` | H2 の仕分け。`select` で判断し、`input` で理由を尋ねる |
| `/brainstorm-search <キーワード>` | 検索結果を短縮 ID 付きで表示する |
| `/brainstorm-show <id>` | 案の詳細を表示する（短縮 ID 可） |
| `/brainstorm-review <id> accept\|reject [理由]` | 既存。短縮 ID を受け付ける |

## 範囲外（今回は作らない）

- 常駐する Web サーバーと、ブラウザからの採否記録。書き込みを伴う HTTP 面は認証と同時書き込みの設計が必要になる。HTML レポートで足りないと分かってから検討する。
- TUI のフルスクリーン画面。仕分けモードで足りるか、使ってみてから判断する。
- 表示言語の切り替え。ハーネスの入出力は英語に統一している。

## 実装順と完了条件

| 順 | 項目 | 完了条件 |
|---|---|---|
| 1 | H1 短縮 ID | `show` `review` `get_idea` `review_idea` が `9de84901:12` と `latest:12` を受け付け、曖昧なら候補付きのエラーを返す |
| 2 | H3 表示整形 | `run` `show` `search` が共通の整形関数を使い、次の一手を表示する。`--json` の出力は変わらない |
| 3 | H2 仕分け（CLI） | 標準入力から `a` `r` `s` `d` `q` を受け付け、理由付きで記録する。EOF で中断しても記録が残る |
| 4 | H6 進捗 | TTY では段階番号と経過時間を表示する。TTY でなければ従来形式 |
| 5 | H5 ブリーフ | YAML を `brainstorm` と同じ検証に通す。フラグが優先される |
| 6 | H4 HTML レポート | 単一ファイルを出力する。本文をエスケープする。絞り込みが動く |
| 7 | H7 pi コマンド | 仕分け・検索・詳細を pi から使える |

各項目に、モック LLM で動くテストを付ける。表示の確認は文字列の部分一致に留め、整形の細部まで固定しない。
