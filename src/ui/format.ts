/**
 * 人間向けの表示整形。入力はエージェントと同じ結果契約（src/agent/contract.ts）で、ここは文字列を作るだけ。
 * `--json` の出力には使わない。
 */
import type { AgentIdea, AgentIdeaDetail, AgentLoopResult, AgentReviewResult, AgentRunResult, AgentSearchResult, LoopStopReason } from "../agent/contract.ts";
import type { IdeaStatus } from "../harness/types.ts";

// ---- 色 --------------------------------------------------------------------

export type Paint = { dim(s: string): string; bold(s: string): string; status(status: IdeaStatus, s?: string): string; wild(s: string): string };

const ansi = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const STATUS_CODE: Record<IdeaStatus, string> = { pending: "33", accepted: "32", rejected: "31" };

export function makePaint(color: boolean): Paint {
  if (!color) return { dim: (s) => s, bold: (s) => s, status: (st, s) => s ?? st, wild: (s) => s };
  return { dim: ansi("2"), bold: ansi("1"), status: (st, s) => ansi(STATUS_CODE[st])(s ?? st), wild: ansi("35") };
}

/** TTY のときだけ色を付ける。NO_COLOR が設定されていれば付けない。 */
export function colorEnabled(stream: { isTTY?: boolean }): boolean {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR;
}

// ---- 短縮 ID ---------------------------------------------------------------

const MIN_PREFIX = 8;

/**
 * run_id を、他の run と区別できる最短の前方一致（8 文字以上）に縮める。
 * 返す関数は idea_id（`<run_id>:<n>`）と run_id のどちらも受け付ける。
 */
export function makeShortener(runIds: readonly string[]): (id: string) => string {
  const ids = [...new Set(runIds)];
  const short = new Map<string, string>();
  for (const id of ids) {
    let len = Math.min(MIN_PREFIX, id.length);
    while (len < id.length && ids.some((o) => o !== id && o.startsWith(id.slice(0, len)))) len++;
    short.set(id, id.slice(0, len));
  }
  return (id) => {
    if (short.has(id)) return short.get(id)!;
    const colon = id.lastIndexOf(":");
    const run = colon > 0 ? id.slice(0, colon) : id;
    return short.has(run) ? `${short.get(run)}${id.slice(colon)}` : id;
  };
}

// ---- 部品 ------------------------------------------------------------------

export type Surface = "cli" | "pi";
export type FormatOptions = { paint: Paint; short: (id: string) => string; surface: Surface };

const CLI = "node src/cli.ts";

/** ISO 時刻をローカル時刻の `YYYY-MM-DD HH:mm` にする。 */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const f2 = (x: number) => x.toFixed(2);

export function scoreText(e: AgentIdea["evaluation"]): string {
  const sim = `過去案との類似 ${f2(e.max_similarity_to_history)}`;
  const s = e.estimated_scores;
  if (!s) return `採点なし  ${sim}`;
  return `推定 ${f2(s.total)}（新規性 ${f2(s.novelty)}・実現性 ${f2(s.feasibility)}・インパクト ${f2(s.impact)}）  ${sim}`;
}

const REJECT_LABEL = { similarity: "過去案と類似", viability: "成立条件不足", not_selected: "選外" } as const;

function statusLabel(idea: AgentIdea, paint: Paint): string {
  const reason = idea.evaluation.reject_reason ? `: ${REJECT_LABEL[idea.evaluation.reject_reason]}` : "";
  return paint.status(idea.status, `${idea.status}${reason}`);
}

/** 1 案のカード。label は先頭の番号や記号（例 " 1."、" W."）。空なら字下げしない。 */
export function formatIdeaCard(idea: AgentIdea, label: string, o: FormatOptions): string[] {
  const c = idea.content;
  const head = `${label ? `${label} ` : ""}${idea.evaluation.is_wildcard ? o.paint.wild("[ワイルドカード] ") : ""}${o.paint.bold(c.title)}`;
  const pad = label ? " ".repeat(label.length + 1) : "  ";
  return [
    `${head}  ${o.paint.dim(o.short(idea.idea_id))}  ${statusLabel(idea, o.paint)}`,
    `${pad}${c.summary}`,
    `${pad}誰の　 ${c.who || "—"}`,
    `${pad}コスト ${c.cost || "—"}`,
    `${pad}どう　 ${c.how || "—"}`,
    `${pad}${o.paint.dim(scoreText(idea.evaluation))}`,
  ];
}

function facetsText(f: { target: string; intervention: string; constraint: string; operator: string }): string {
  return `対象 ${f.target} / 介入 ${f.intervention} / 制約 ${f.constraint} / 思考 ${f.operator}`;
}

function seedsText(seeds: readonly { source: string; text: string }[]): string {
  return seeds.map((s) => `[${s.source}] ${s.text}`).join(" | ");
}

/** 次に打てるコマンド。CLI と pi で書き方が違う。 */
export function nextSteps(kind: "run" | "search" | "show", ref: string, o: FormatOptions): string[] {
  const cli = o.surface === "cli";
  const cmd = (cliCmd: string, piCmd: string, note: string) => `  ${cli ? `${CLI} ${cliCmd}` : piCmd}    ${o.paint.dim(`# ${note}`)}`;
  const lines =
    kind === "run"
      ? [
          cmd(`triage --run-id ${ref}`, `/brainstorm-triage ${ref}`, "選出案を仕分ける"),
          ...(cli ? [cmd(`report --run-id ${ref}`, "", "HTML で見る")] : []),
        ]
      : kind === "search"
        ? [cmd(`show ${ref}`, `/brainstorm-show ${ref}`, "詳細を見る")]
        : [cmd(`review ${ref} accept --reason "…"`, `/brainstorm-review ${ref} accept 理由`, "採否を記録する")];
  return ["", "次の一手:", ...lines];
}

// ---- 結果ごとの整形 --------------------------------------------------------

export function formatRun(r: AgentRunResult, o: FormatOptions): string {
  const runShort = o.short(r.run_id);
  const req = r.request;
  const lines = [
    `${o.paint.bold(`run ${runShort}`)}  ${formatTime(r.run_ts)}   テーマ: ${req.theme ?? "なし"}${r.reused ? o.paint.dim("  （保存済みの結果。モデルは呼んでいない）") : ""}`,
    ...(req.constraints.length > 0 ? [`  必須条件  ${req.constraints.join(" / ")}`] : []),
    ...(req.audience ? [`  想定利用者 ${req.audience}`] : []),
    `  シード    ${seedsText(r.seeds)}`,
    `  発散軸    ${facetsText(r.facets)}`,
    `  生成 ${r.counts.generated} 件 → 類似で棄却 ${r.counts.repelled} / 成立条件不足 ${r.counts.not_viable} / 選出 ${r.counts.selected}`,
    "",
  ];
  let n = 0;
  for (const idea of r.selected) {
    const label = idea.evaluation.is_wildcard ? " W." : `${String(++n).padStart(2)}.`;
    lines.push(...formatIdeaCard(idea, label, o), "");
  }
  if (r.selected.length === 0) lines.push("  選出された案はありません。", "");
  if (r.warnings.length > 0) {
    lines.push("警告:", ...r.warnings.map((w) => `  ${w.stage}${w.model ? ` [${w.model}]` : ""}: ${w.message}`));
  }
  if (r.selected.length > 0) lines.push(...nextSteps("run", runShort, o));
  return lines.join("\n").trimEnd();
}

export function formatSearch(r: AgentSearchResult, o: FormatOptions): string {
  if (r.items.length === 0) return "該当する案はありません。--status rejected で棄却された候補も含められます。";
  const lines = r.items.map((i) => {
    const score = i.estimated_total === null ? "  — " : f2(i.estimated_total);
    return `${o.paint.status(i.status, i.status.padEnd(8))} ${score}  ${o.paint.dim(o.short(i.idea_id).padEnd(12))} ${i.is_wildcard ? o.paint.wild("W ") : ""}${i.title}`;
  });
  lines.push(o.paint.dim(`(${r.total} 件中 ${r.items.length} 件)${r.next_cursor ? `  続き: --cursor ${r.next_cursor}` : ""}`));
  lines.push(...nextSteps("search", o.short(r.items[0]!.idea_id), o));
  return lines.join("\n");
}

export function formatDetail(d: AgentIdeaDetail, o: FormatOptions, opts: { nextSteps?: boolean } = {}): string {
  const { idea, provenance: p } = d;
  const ref = o.short(idea.idea_id);
  const lines = [
    ...formatIdeaCard(idea, "", o),
    `  仕組み ${idea.content.mechanism || "—"}`,
    `  タグ　 ${idea.content.tags.join(", ") || "—"}`,
    "",
    `${o.paint.bold(`run ${o.short(idea.run_id)}`)}  ${formatTime(p.run_ts)}  生成モデル ${idea.evaluation.generated_by}`,
    `  テーマ    ${p.theme ?? "なし"}`,
    ...(p.constraints.length > 0 ? [`  必須条件  ${p.constraints.join(" / ")}`] : []),
    ...(p.audience ? [`  想定利用者 ${p.audience}`] : []),
    `  シード    ${seedsText(p.seeds)}`,
    `  発散軸    ${facetsText(p.facets)}`,
  ];
  if (d.reviews.length > 0) {
    lines.push("", "採否の記録:", ...d.reviews.map((r) => `  ${formatTime(r.ts)}  ${o.paint.status(r.status)}${r.reason ? `  ${r.reason}` : ""}`));
  }
  if (idea.status === "pending" && opts.nextSteps !== false) lines.push(...nextSteps("show", ref, o));
  return lines.join("\n");
}

export function formatReview(r: AgentReviewResult, o: FormatOptions): string {
  const change = r.previous_status === r.status ? o.paint.status(r.status) : `${r.previous_status} → ${o.paint.status(r.status)}`;
  return `${o.short(r.idea_id)}  ${change}  ${r.title}${r.reason ? `  （${r.reason}）` : ""}`;
}

const STOP_LABEL: Record<LoopStopReason, string> = {
  runs: "指定の run 数に達した",
  duration: "指定の時間が過ぎた",
  budget: "呼び出し予算を使い切った",
  failures: "run が続けて失敗した",
  quota: "1 時間あたりの run 数の上限に達した",
  stopped: "Ctrl-C で止めた",
  aborted: "中断した",
};

export function formatLoop(r: AgentLoopResult, o: FormatOptions): string {
  const min = Math.floor(r.elapsed_ms / 60_000);
  const sec = Math.floor((r.elapsed_ms % 60_000) / 1000);
  const lines = [
    `${o.paint.bold(`loop ${r.loop_id}`)}  ${min}:${String(sec).padStart(2, "0")}  停止理由: ${STOP_LABEL[r.stopped_by]}`,
    `  run      成功 ${r.runs.ok} / 失敗 ${r.runs.failed}`,
    `  案       生成 ${r.ideas.generated} → 類似ゲート通過 ${r.ideas.passed_gate} → 選出 ${r.ideas.selected}（毎分 ${r.ideas.per_minute} 件）`,
    `  モデル   呼び出し ${r.model_calls} / 失敗・切替 ${r.model_failures}`,
  ];
  if (r.warnings.length > 0) {
    lines.push("", "警告（先頭 20 件）:", ...r.warnings.map((w) => `  ${w.stage}${w.model ? ` [${w.model}]` : ""}: ${w.message.slice(0, 160)}`));
  }
  if (r.ideas.selected > 0) {
    const cli = o.surface === "cli";
    lines.push(
      "",
      "次の一手:",
      `  ${cli ? `${CLI} triage` : "/brainstorm-triage"}    ${o.paint.dim("# 選出案を仕分ける")}`,
      ...(cli ? [`  ${CLI} report    ${o.paint.dim("# HTML で見比べる")}`] : []),
    );
  }
  return lines.join("\n");
}
