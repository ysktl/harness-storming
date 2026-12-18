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
  const sim = `similarity to past ${f2(e.max_similarity_to_history)}`;
  const s = e.estimated_scores;
  if (!s) return `not scored  ${sim}`;
  return `est. ${f2(s.total)} (novelty ${f2(s.novelty)}, feasibility ${f2(s.feasibility)}, impact ${f2(s.impact)})  ${sim}`;
}

const REJECT_LABEL = { similarity: "similar to past idea", viability: "missing who/cost/how", constraint: "breaks the constraint", not_selected: "not selected" } as const;

function statusLabel(idea: AgentIdea, paint: Paint): string {
  const e = idea.evaluation;
  const reason = e.reject_reason ? `: ${REJECT_LABEL[e.reject_reason]}${e.constraint_violation ? ` (${e.constraint_violation})` : ""}` : "";
  return paint.status(idea.status, `${idea.status}${reason}`);
}

/** 1 案のカード。label は先頭の番号や記号（例 " 1."、" W."）。空なら字下げしない。 */
export function formatIdeaCard(idea: AgentIdea, label: string, o: FormatOptions): string[] {
  const c = idea.content;
  const head = `${label ? `${label} ` : ""}${idea.evaluation.is_wildcard ? o.paint.wild("[wildcard] ") : ""}${o.paint.bold(c.title)}`;
  const pad = label ? " ".repeat(label.length + 1) : "  ";
  return [
    `${head}  ${o.paint.dim(o.short(idea.idea_id))}  ${statusLabel(idea, o.paint)}`,
    `${pad}${c.summary}`,
    `${pad}Who   ${c.who || "—"}`,
    `${pad}Cost  ${c.cost || "—"}`,
    `${pad}How   ${c.how || "—"}`,
    `${pad}${o.paint.dim(scoreText(idea.evaluation))}`,
  ];
}

function facetsText(f: { target: string; intervention: string; constraint: string; operator: string }): string {
  return `target ${f.target} / intervention ${f.intervention} / constraint ${f.constraint} / operator ${f.operator}`;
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
          cmd(`triage --run-id ${ref}`, `/brainstorm-triage ${ref}`, "triage the selected ideas"),
          ...(cli ? [cmd(`report --run-id ${ref}`, "", "view as HTML")] : []),
        ]
      : kind === "search"
        ? [cmd(`show ${ref}`, `/brainstorm-show ${ref}`, "show details")]
        : [cmd(`review ${ref} accept --reason "…"`, `/brainstorm-review ${ref} accept reason`, "record a verdict")];
  return ["", "Next steps:", ...lines];
}

// ---- 結果ごとの整形 --------------------------------------------------------

export function formatRun(r: AgentRunResult, o: FormatOptions): string {
  const runShort = o.short(r.run_id);
  const req = r.request;
  const lines = [
    `${o.paint.bold(`run ${runShort}`)}  ${formatTime(r.run_ts)}   theme: ${req.theme ?? "none"}${r.reused ? o.paint.dim("  (saved result; no model was called)") : ""}`,
    ...(req.constraints.length > 0 ? [`  requirements  ${req.constraints.join(" / ")}`] : []),
    ...(req.audience ? [`  audience      ${req.audience}`] : []),
    `  seeds         ${seedsText(r.seeds)}`,
    `  axes          ${facetsText(r.facets)}`,
    `  generated ${r.counts.generated} → rejected as similar ${r.counts.repelled} / missing who/cost/how ${r.counts.not_viable} / breaks constraint ${r.counts.breaks_constraint} / selected ${r.counts.selected}`,
    "",
  ];
  let n = 0;
  for (const idea of r.selected) {
    const label = idea.evaluation.is_wildcard ? " W." : `${String(++n).padStart(2)}.`;
    lines.push(...formatIdeaCard(idea, label, o), "");
  }
  if (r.selected.length === 0) lines.push("  No ideas were selected.", "");
  if (r.warnings.length > 0) {
    lines.push("Warnings:", ...r.warnings.map((w) => `  ${w.stage}${w.model ? ` [${w.model}]` : ""}: ${w.message}`));
  }
  if (r.selected.length > 0) lines.push(...nextSteps("run", runShort, o));
  return lines.join("\n").trimEnd();
}

export function formatSearch(r: AgentSearchResult, o: FormatOptions): string {
  if (r.items.length === 0) return "No matching ideas. Add --status rejected to include rejected candidates.";
  const lines = r.items.map((i) => {
    const score = i.estimated_total === null ? "  — " : f2(i.estimated_total);
    return `${o.paint.status(i.status, i.status.padEnd(8))} ${score}  ${o.paint.dim(o.short(i.idea_id).padEnd(12))} ${i.is_wildcard ? o.paint.wild("W ") : ""}${i.title}`;
  });
  lines.push(o.paint.dim(`(${r.items.length} of ${r.total})${r.next_cursor ? `  more: --cursor ${r.next_cursor}` : ""}`));
  lines.push(...nextSteps("search", o.short(r.items[0]!.idea_id), o));
  return lines.join("\n");
}

export function formatDetail(d: AgentIdeaDetail, o: FormatOptions, opts: { nextSteps?: boolean } = {}): string {
  const { idea, provenance: p } = d;
  const ref = o.short(idea.idea_id);
  const lines = [
    ...formatIdeaCard(idea, "", o),
    `  Mechanism ${idea.content.mechanism || "—"}`,
    `  Tags      ${idea.content.tags.join(", ") || "—"}`,
    "",
    `${o.paint.bold(`run ${o.short(idea.run_id)}`)}  ${formatTime(p.run_ts)}  generated by ${idea.evaluation.generated_by}`,
    `  theme         ${p.theme ?? "none"}`,
    ...(p.constraints.length > 0 ? [`  requirements  ${p.constraints.join(" / ")}`] : []),
    ...(p.audience ? [`  audience      ${p.audience}`] : []),
    `  seeds         ${seedsText(p.seeds)}`,
    `  axes          ${facetsText(p.facets)}`,
  ];
  if (d.reviews.length > 0) {
    lines.push("", "Reviews:", ...d.reviews.map((r) => `  ${formatTime(r.ts)}  ${o.paint.status(r.status)}${r.reason ? `  ${r.reason}` : ""}`));
  }
  if (idea.status === "pending" && opts.nextSteps !== false) lines.push(...nextSteps("show", ref, o));
  return lines.join("\n");
}

export function formatReview(r: AgentReviewResult, o: FormatOptions): string {
  const change = r.previous_status === r.status ? o.paint.status(r.status) : `${r.previous_status} → ${o.paint.status(r.status)}`;
  return `${o.short(r.idea_id)}  ${change}  ${r.title}${r.reason ? `  (${r.reason})` : ""}`;
}

const STOP_LABEL: Record<LoopStopReason, string> = {
  runs: "reached the requested number of runs",
  duration: "the requested duration elapsed",
  budget: "used up the call budget",
  failures: "runs failed repeatedly",
  quota: "reached the hourly run limit",
  stopped: "stopped with Ctrl-C",
  aborted: "aborted",
};

export function formatLoop(r: AgentLoopResult, o: FormatOptions): string {
  const min = Math.floor(r.elapsed_ms / 60_000);
  const sec = Math.floor((r.elapsed_ms % 60_000) / 1000);
  const lines = [
    `${o.paint.bold(`loop ${r.loop_id}`)}  ${min}:${String(sec).padStart(2, "0")}  stopped: ${STOP_LABEL[r.stopped_by]}`,
    `  runs     ok ${r.runs.ok} / failed ${r.runs.failed}`,
    `  ideas    generated ${r.ideas.generated} → passed gate ${r.ideas.passed_gate} → selected ${r.ideas.selected} (${r.ideas.per_minute} per minute)`,
    `  model    calls ${r.model_calls} / failures and switches ${r.model_failures}`,
  ];
  if (r.warnings.length > 0) {
    lines.push("", "Warnings (first 20):", ...r.warnings.map((w) => `  ${w.stage}${w.model ? ` [${w.model}]` : ""}: ${w.message.slice(0, 160)}`));
  }
  if (r.ideas.selected > 0) {
    const cli = o.surface === "cli";
    lines.push(
      "",
      "Next steps:",
      `  ${cli ? `${CLI} triage` : "/brainstorm-triage"}    ${o.paint.dim("# triage the selected ideas")}`,
      ...(cli ? [`  ${CLI} report    ${o.paint.dim("# compare them in HTML")}`] : []),
    );
  }
  return lines.join("\n");
}
