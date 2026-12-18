/**
 * 仕分けモード。未レビュー（pending）の案を 1 件ずつ判断させ、判断のたびに review を追記する。
 * 判断の取り方（CLI の 1 キー入力、pi のダイアログ）は decide として外から渡す。
 */
import { type Actor, authorize } from "../agent/authz.ts";
import type { AgentIdeaDetail } from "../agent/contract.ts";
import { getIdea, reviewIdea, searchIdeas } from "../agent/usecases.ts";
import type { HistoryStore } from "../storage/history.ts";
import { type FormatOptions, formatDetail, formatIdeaCard } from "./format.ts";

export type Decision = { action: "accept" | "reject"; reason?: string } | { action: "skip" } | { action: "quit" };
export type Decide = (item: AgentIdeaDetail, index: number, total: number) => Promise<Decision>;
export type TriageSummary = { total: number; accepted: number; rejected: number; skipped: number; remaining: number };

/** 対象の idea_id（新しい run 順）。run は完全 ID・前方一致・latest を受け付ける。 */
export function pendingIdeaIds(store: HistoryStore, run?: string): string[] {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = searchIdeas({ status: ["pending"], limit: 50, ...(run ? { run_id: run } : {}), ...(cursor ? { cursor } : {}) }, store);
    ids.push(...page.items.map((i) => i.idea_id));
    cursor = page.next_cursor;
  } while (cursor);
  return ids;
}

export async function triage(store: HistoryStore, opts: { run?: string }, decide: Decide, actor: Actor): Promise<TriageSummary> {
  authorize(actor, "review");
  const ids = pendingIdeaIds(store, opts.run);
  const summary: TriageSummary = { total: ids.length, accepted: 0, rejected: 0, skipped: 0, remaining: ids.length };
  for (const [n, id] of ids.entries()) {
    const decision = await decide(getIdea({ idea_id: id }, store), n, ids.length);
    if (decision.action === "quit") break;
    summary.remaining--;
    if (decision.action === "skip") {
      summary.skipped++;
      continue;
    }
    reviewIdea({ idea_id: id, verdict: decision.action, ...(decision.reason ? { reason: decision.reason } : {}) }, store, actor);
    summary[decision.action === "accept" ? "accepted" : "rejected"]++;
  }
  return summary;
}

export function formatTriageSummary(s: TriageSummary): string {
  if (s.total === 0) return "No ideas are pending review.";
  return `accept ${s.accepted} / reject ${s.rejected} / skip ${s.skipped}${s.remaining > 0 ? ` / remaining ${s.remaining}` : ""} (${s.total} total)`;
}

/** 1 行読む。入力が終わったら null。 */
export type ReadLine = (prompt: string) => Promise<string | null>;

/**
 * 端末向けの decide。a / r / s / d / q を 1 行ずつ読む。a・r の後に理由を尋ねる（空 Enter で省略）。
 * 入力の終わり（EOF）は quit として扱う。
 */
export function terminalDecider(read: ReadLine, print: (text: string) => void, fmt: FormatOptions): Decide {
  return async (item, index, total) => {
    print(["", `[${index + 1}/${total}]`, ...formatIdeaCard(item.idea, "", fmt)].join("\n"));
    for (;;) {
      const key = await read("(a)ccept  (r)eject  (s)kip  (d)etail  (q)uit > ");
      if (key === null) return { action: "quit" };
      switch (key.trim().toLowerCase()) {
        case "a":
        case "r": {
          const reason = await read("Reason (Enter to skip)> ");
          const action = key.trim().toLowerCase() === "a" ? "accept" : "reject";
          return reason?.trim() ? { action, reason: reason.trim() } : { action };
        }
        case "s":
        case "":
          return { action: "skip" };
        case "d":
          print(formatDetail(item, fmt, { nextSteps: false }));
          break;
        case "q":
          return { action: "quit" };
        default:
          print("Enter one of a / r / s / d / q.");
      }
    }
  };
}
