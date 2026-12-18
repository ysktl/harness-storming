#!/usr/bin/env node
/**
 * pi の print モード（`pi -p`）を真似るスタブ。実モデルを呼ばずに、PiCliLlm の起動方法
 * （引数・stdin・子プロセスに渡る環境変数）と、失敗したときの自動切替・冷却の保存を確かめる。
 *
 *   PI_FAKE_FAIL='{"provider/model":"429 Too Many Requests, retry-after 30"}'  そのモデルを失敗させる
 *   PI_FAKE_SLEEP_MS='{"provider/model":5000}'                           応答の前にその時間だけ待つ（時間切れの確認用）
 *   PI_FAKE_LOG=/path/calls.jsonl                                          呼び出しごとに 1 行記録する
 *
 * 名前を PI_ で始めるのは、PiCliLlm の環境変数の許可リストを通すため。
 */
import { appendFileSync } from "node:fs";
import { MockLlm } from "../../src/adapters/llm.ts";

const ISOLATION = ["-p", "--no-tools", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--offline"];

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const model = flag("--model") ?? "";
const system = flag("--system-prompt") ?? "";
let input = "";
for await (const chunk of process.stdin) input += chunk;

const missing = ISOLATION.filter((f) => !args.includes(f));
if (process.env.PI_FAKE_LOG) {
  appendFileSync(process.env.PI_FAKE_LOG, `${JSON.stringify({ model, step: /<!-- step: (\w+) -->/.exec(input)?.[1] ?? null, missing, env: Object.keys(process.env).sort() })}\n`);
}
if (missing.length > 0) {
  process.stderr.write(`fake-pi: missing isolation flags ${missing.join(" ")}\n`);
  process.exit(2);
}
const sleepMs = (JSON.parse(process.env.PI_FAKE_SLEEP_MS ?? "{}") as Record<string, number>)[model];
if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
const failure = (JSON.parse(process.env.PI_FAKE_FAIL ?? "{}") as Record<string, string>)[model];
if (failure) {
  process.stderr.write(`Error: ${failure}\n`);
  process.exit(1);
}
process.stdout.write(await new MockLlm().complete(model, { system, user: input }, { temperature: 1, maxTokens: 1 }));
