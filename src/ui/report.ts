/**
 * 静的 HTML レポート。外部リソースに依存しない 1 ファイルを返す。履歴は書き換えない。
 * 案の本文はモデル出力なので、埋め込む文字列はすべて esc() を通す。
 */
import { type AgentIdea, selectedIdeas, toAgentIdea } from "../agent/contract.ts";
import { resolveRunRef } from "../agent/usecases.ts";
import type { RunRecord } from "../harness/types.ts";
import type { HistoryStore } from "../storage/history.ts";
import { formatTime, makeShortener } from "./format.ts";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESC[c]!);
}

const STATUS_JA = { pending: "未レビュー", accepted: "採用", rejected: "不採用" } as const;
const REJECT_JA = { similarity: "過去案と類似", viability: "成立条件不足", not_selected: "選外" } as const;
const f2 = (x: number) => x.toFixed(2);

function card(idea: AgentIdea, short: string): string {
  const c = idea.content;
  const e = idea.evaluation;
  const s = e.estimated_scores;
  const text = [c.title, c.summary, c.mechanism, c.who, c.cost, c.how, ...c.tags].join(" ").toLowerCase();
  const reason = e.reject_reason ? `：${REJECT_JA[e.reject_reason]}` : "";
  const review = (v: "accept" | "reject") => `node src/cli.ts review ${short} ${v} --reason ""`;
  return `<article class="card" data-status="${idea.status}" data-text="${esc(text)}">
  <header>
    <h3>${e.is_wildcard ? '<span class="badge wild">ワイルドカード</span> ' : ""}${esc(c.title)}</h3>
    <span class="badge ${idea.status}">${STATUS_JA[idea.status]}${esc(reason)}</span>
  </header>
  <p>${esc(c.summary)}</p>
  <dl>
    <dt>誰の</dt><dd>${esc(c.who || "—")}</dd>
    <dt>コスト</dt><dd>${esc(c.cost || "—")}</dd>
    <dt>どう</dt><dd>${esc(c.how || "—")}</dd>
    <dt>仕組み</dt><dd>${esc(c.mechanism || "—")}</dd>
  </dl>
  ${c.tags.length > 0 ? `<p class="tags">${c.tags.map((t) => `<span>${esc(t)}</span>`).join("")}</p>` : ""}
  <p class="meta">${s ? `推定 ${f2(s.total)}（新規性 ${f2(s.novelty)}・実現性 ${f2(s.feasibility)}・インパクト ${f2(s.impact)}）` : "採点なし"} ・ 過去案との類似 ${f2(e.max_similarity_to_history)} ・ <code>${esc(short)}</code></p>
  <p class="actions">
    <button type="button" data-copy="${esc(review("accept"))}">accept コマンドをコピー</button>
    <button type="button" data-copy="${esc(review("reject"))}">reject コマンドをコピー</button>
  </p>
</article>`;
}

function runSection(run: RunRecord, short: (id: string) => string): string {
  const selected = selectedIdeas(run).map((i) => toAgentIdea(run.run_id, i));
  const others = run.ideas.filter((i) => i.reject_reason !== null).map((i) => toAgentIdea(run.run_id, i));
  const f = run.facets;
  const cond = [
    ...(run.constraints && run.constraints.length > 0 ? [`<dt>必須条件</dt><dd>${esc(run.constraints.join(" / "))}</dd>`] : []),
    ...(run.audience ? [`<dt>想定利用者</dt><dd>${esc(run.audience)}</dd>`] : []),
  ].join("");
  return `<section class="run">
  <h2>run <code>${esc(short(run.run_id))}</code> <small>${esc(formatTime(run.ts))}</small></h2>
  <dl class="run-meta">
    <dt>テーマ</dt><dd>${esc(run.theme ?? "なし")}</dd>${cond}
    <dt>シード</dt><dd>${run.seeds.map((s) => `[${esc(s.source)}] ${esc(s.text)}`).join("<br>")}</dd>
    <dt>発散軸</dt><dd>対象 ${esc(f.target)} / 介入 ${esc(f.intervention)} / 制約 ${esc(f.constraint)} / 思考 ${esc(f.operator)}</dd>
    <dt>件数</dt><dd>生成 ${run.ideas.length} → 選出 ${selected.length}</dd>
  </dl>
  <div class="cards">${selected.map((i) => card(i, short(i.idea_id))).join("\n") || "<p>選出された案はありません。</p>"}</div>
  ${others.length > 0 ? `<details><summary>棄却された候補 ${others.length} 件</summary><div class="cards">${others.map((i) => card(i, short(i.idea_id))).join("\n")}</div></details>` : ""}
</section>`;
}

const STYLE = `
:root{--bg:#fafaf8;--fg:#1f2328;--muted:#5f6670;--card:#fff;--line:#d9dce0;--accent:#2f6feb;--pending:#9a6700;--accepted:#1a7f37;--rejected:#b42318;--wild:#8250df;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#111317;--fg:#e6e8eb;--muted:#9aa3ad;--card:#1a1d23;--line:#30353d;--accent:#6ea8fe;--pending:#d4a72c;--accepted:#3fb950;--rejected:#f47067;--wild:#bc8cff;color-scheme:dark}}
:root[data-theme="dark"]{--bg:#111317;--fg:#e6e8eb;--muted:#9aa3ad;--card:#1a1d23;--line:#30353d;--accent:#6ea8fe;--pending:#d4a72c;--accepted:#3fb950;--rejected:#f47067;--wild:#bc8cff;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:1.4rem;margin:0 0 4px}h2{font-size:1.1rem;margin:32px 0 8px}h2 small{color:var(--muted);font-weight:normal}
h3{font-size:1rem;margin:0}
.lead{color:var(--muted);margin:0 0 16px}
.filters{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;position:sticky;top:0;background:var(--bg);padding:8px 0;border-bottom:1px solid var(--line);z-index:1}
.filters input[type=search]{flex:1 1 220px;min-width:0;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);font:inherit}
.filters label{white-space:nowrap}
.run-meta{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:0 0 12px;color:var(--muted)}
.run-meta dd{margin:0;overflow-wrap:anywhere}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 14px;min-width:0}
.card header{display:flex;justify-content:space-between;gap:8px;align-items:flex-start}
.card p{margin:8px 0;overflow-wrap:anywhere}
.card dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 10px;margin:8px 0}
.card dt{color:var(--muted)}.card dd{margin:0;overflow-wrap:anywhere}
.badge{font-size:.78rem;border:1px solid currentColor;border-radius:999px;padding:0 8px;white-space:nowrap}
.badge.pending{color:var(--pending)}.badge.accepted{color:var(--accepted)}.badge.rejected{color:var(--rejected)}.badge.wild{color:var(--wild)}
.tags span{display:inline-block;font-size:.8rem;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 6px;margin:0 4px 4px 0}
.meta{color:var(--muted);font-size:.85rem}
.actions{display:flex;flex-wrap:wrap;gap:6px}
button{font:inherit;font-size:.82rem;padding:3px 10px;border:1px solid var(--line);border-radius:6px;background:transparent;color:var(--accent);cursor:pointer}
button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
details{margin-top:12px}summary{cursor:pointer;color:var(--muted)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85em}
.hidden{display:none}
`;

const SCRIPT = `
const q=document.getElementById("q"),boxes=[...document.querySelectorAll("[data-filter-status]")];
function apply(){const terms=q.value.toLowerCase().split(/\\s+/).filter(Boolean);const on=new Set(boxes.filter(b=>b.checked).map(b=>b.dataset.filterStatus));
let shown=0;for(const c of document.querySelectorAll(".card")){const ok=on.has(c.dataset.status)&&terms.every(t=>c.dataset.text.includes(t));c.classList.toggle("hidden",!ok);if(ok)shown++}
document.getElementById("count").textContent=shown+" 件表示"}
q.addEventListener("input",apply);boxes.forEach(b=>b.addEventListener("change",apply));
document.addEventListener("click",async e=>{const b=e.target.closest("[data-copy]");if(!b)return;const old=b.textContent;
try{await navigator.clipboard.writeText(b.dataset.copy);b.textContent="コピーしました"}catch{window.prompt("コピーしてください",b.dataset.copy)}setTimeout(()=>b.textContent=old,1500)});
apply();
`;

/** run を新しい順に並べたレポートを作る。run は完全 ID・前方一致・latest を受け付ける。 */
export function buildReport(store: HistoryStore, opts: { run?: string; now?: Date } = {}): { html: string; runs: number; ideas: number } {
  const all = store.loadRuns();
  const short = makeShortener(all.map((r) => r.run_id));
  let runs = [...all].reverse();
  if (opts.run) {
    const run = resolveRunRef(all, opts.run, "run_id");
    runs = run ? [run] : [];
  }
  const ideas = runs.reduce((n, r) => n + r.ideas.length, 0);
  const title = runs.length === 1 ? `ブレスト結果 run ${short(runs[0]!.run_id)}` : "ブレスト結果";
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${esc(title)}</h1>
<p class="lead">${runs.length} run・${ideas} 件 ・ ${esc(formatTime((opts.now ?? new Date()).toISOString()))} 作成。スコアは採点モデルによる推定値です。</p>
<div class="filters" role="search">
  <input id="q" type="search" placeholder="キーワードで絞り込む" aria-label="キーワードで絞り込む">
  <label><input type="checkbox" data-filter-status="pending" checked> 未レビュー</label>
  <label><input type="checkbox" data-filter-status="accepted" checked> 採用</label>
  <label><input type="checkbox" data-filter-status="rejected" checked> 不採用</label>
  <span id="count" aria-live="polite"></span>
</div>
${runs.map((r) => runSection(r, short)).join("\n") || "<p>履歴がありません。</p>"}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
  return { html, runs: runs.length, ideas };
}
