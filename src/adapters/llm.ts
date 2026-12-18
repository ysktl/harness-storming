import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { Rng } from "../harness/rng.ts";
import type { ChatPrompt, LlmClient, LlmOptions } from "../harness/types.ts";

/** pi 子プロセスに渡してよい環境変数。ホストにある他サービスの認証情報は渡さない。 */
const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|LANGUAGE|TZ|TMPDIR|LC_\w+|XDG_\w+|PI_\w+|OPENROUTER_API_KEY|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_(FILE|DIR)|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy)$/;

export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && ENV_ALLOW.test(k)));
}

/**
 * pi を print モードのサブプロセスとして呼ぶ。環境変数は childEnv() の許可リストだけを渡す。プロンプトは stdin で渡す。
 * pi の CLI は temperature / max_tokens を受け付けないため、それらはモデル既定になる。
 * 細かく制御したい場合は pi 拡張経由（ctx.modelRegistry.complete）で実行する。
 */
/** Node が子プロセスの pi に出させる定型の警告（権限モデルの SecurityWarning など）を、エラーメッセージから除く。 */
export function withoutNodeWarnings(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\(node:\d+\) \[\w+\] \w*Warning:|^\(Use `node --trace-warnings/.test(l))
    .join("\n")
    .trim();
}

/**
 * pi の実行ファイルを探す。見つからなければ null。`/` を含む名前はそのパスだけを見る。
 * Node の権限モデル（コンテナ内の --permission）で候補を読めないときは確かめようがないので、見つかったものとして扱う
 * （子プロセスの起動は fs の権限に縛られない）。
 */
export function locatePi(bin = process.env.PI_BIN ?? "pi", path = process.env.PATH ?? ""): string | null {
  const candidates = bin.includes("/") || isAbsolute(bin) ? [bin] : path.split(delimiter).filter(Boolean).map((d) => join(d, bin));
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED") return bin;
    }
  }
  return null;
}

export class PiCliLlm implements LlmClient {
  private readonly bin: string;
  private readonly timeoutMs: number;

  constructor(opts: { bin?: string; timeoutMs: number }) {
    this.bin = opts.bin ?? process.env.PI_BIN ?? "pi";
    this.timeoutMs = opts.timeoutMs;
  }

  complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const args = [
      "-p",
      "--model", model,
      "--system-prompt", prompt.system,
      "--no-tools", "--no-session", "--no-extensions", "--no-skills",
      "--no-context-files", "--no-prompt-templates", "--no-mcp", "--offline",
    ];
    return new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const child = spawn(this.bin, args, { stdio: ["pipe", "pipe", "pipe"], signal, env: childEnv() });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.on("error", (e: NodeJS.ErrnoException) => {
        // 時間切れは分類できる文言にして、RoutedLlm に別モデルへ切り替えさせる。
        if (timeout.aborted && !options.signal?.aborted) return reject(new Error(`pi ${model} timed out after ${Math.round(this.timeoutMs / 1000)}s`));
        // pi が見つからない・実行できないのは設定の誤りなので、再試行も別モデルへの切替もしない。
        const err = Object.assign(new Error(`pi ${model}: ${e.message}`), { retryable: !(e.code === "ENOENT" || e.code === "EACCES") });
        reject(err);
      });
      child.on("close", (code) => {
        if (code === 0 && out.trim()) resolve(out.trim());
        else reject(new Error(`pi ${model} exited ${code}: ${withoutNodeWarnings(err || out).slice(0, 400)}`));
      });
      child.stdin.end(prompt.user);
    });
  }
}

const MOCK_MECHANISMS = [
  "当番表を回して負担を分散する", "期限付きの預かり札を発行する", "失敗事例を共有台帳に書き溜める",
  "閑散時間の余剰を予約枠として売る", "合図の色だけで状態を伝える", "近所の拠点で物理的に受け渡す",
  "第三者が立ち会って小口で精算する", "使わなかった分を翌月へ繰り越せるようにする", "最初の一歩だけを代行する",
  "あえて手続きを一段増やして衝動を抑える", "既存の巡回ルートに相乗りする", "紙の札と掲示板だけで回す",
  "季節ごとに役割を入れ替える", "記録を残さず合言葉だけで照合する", "壊れた時の代替手段を先に配っておく",
];
const MOCK_COSTS = ["移動時間", "待ち時間", "初期費用", "心理的な気まずさ", "引き継ぎの手間", "探索の手間", "保管場所", "連絡の往復"];

function promptField(user: string, label: string): string {
  return new RegExp(`${label}[^:：\\n]*[:：][ \\t]*(.*)`).exec(user)?.[1]?.trim() ?? "";
}

/**
 * テスト・オフライン用の決定論的 LLM。プロンプトの `<!-- step: … -->` で役割を判定し、
 * プロンプト内容（シード・軸）から案を組み立てる。同じプロンプトには同じ応答を返す。
 */
export class MockLlm implements LlmClient {
  readonly calls: { model: string; step: string }[] = [];

  async complete(model: string, prompt: ChatPrompt, _options: LlmOptions): Promise<string> {
    const step = /<!-- step: (\w+) -->/.exec(prompt.user)?.[1] ?? "unknown";
    this.calls.push({ model, step });
    const rng = new Rng(`${model}\n${prompt.user}`);
    switch (step) {
      case "generate":
      case "critic":
        return this.diverge(prompt.user, rng, step === "critic" ? "別型" : "");
      case "structure":
        return this.structure(prompt.user);
      case "evaluate":
        return this.evaluate(prompt.user, rng);
      default:
        throw new Error(`MockLlm: unknown step ${step}`);
    }
  }

  private diverge(user: string, rng: Rng, prefix: string): string {
    const n = Number(/(\d+) 個/.exec(user)?.[1] ?? 5);
    const target = promptField(user, "対象");
    const constraint = promptField(user, "制約");
    const operator = promptField(user, "思考オペレータ");
    const seeds = [...user.matchAll(/^- \[[^\]]+\] (.+)$/gm)].map((m) => m[1]!);
    const blocks: string[] = [];
    for (let i = 0; i < n; i++) {
      const mech = rng.pick(MOCK_MECHANISMS);
      const cost = rng.pick(MOCK_COSTS);
      const seed = seeds.length > 0 ? rng.pick(seeds) : "無題";
      const title = `${prefix}${seed.slice(0, 10)}×${mech.slice(0, 8)}${i + 1}`;
      // 7 件に 1 件は成立条件（who）を欠かせ、viability チェックの経路を通す。
      const who = i % 7 === 6 ? "" : target;
      blocks.push(
        [
          `### ${title}`,
          `「${seed}」を手がかりに、${operator}の発想で${mech}。${constraint}でも回る。`,
          `仕組み: ${mech}ことで${cost}が局所で吸収される。番号${rng.int(100000)}。`,
          `誰の: ${who}`,
          `どのコスト: ${cost}`,
          `どう: ${mech}`,
          `型: モック、${title.includes("当番") ? "当番制" : "分散"}`,
        ].join("\n"),
      );
    }
    return blocks.join("\n\n");
  }

  private structure(user: string): string {
    const blocks = user.split(/^### /m).slice(1);
    return JSON.stringify(
      blocks.map((b) => {
        const lines = b.split("\n");
        return {
          title: lines[0]!.trim(),
          summary: lines[1]?.trim() ?? "",
          mechanism: (lines[2] ?? "").replace(/^仕組み:\s*/, "").trim(),
          who: promptField(b, "誰の"),
          cost: promptField(b, "どのコスト"),
          how: promptField(b, "どう"),
          tags: ["モック", lines[0]!.includes("当番") ? "当番制" : "分散"],
        };
      }),
    );
  }

  private evaluate(user: string, rng: Rng): string {
    const ids = [...user.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]!);
    const r = () => Math.round(rng.next() * 100) / 100;
    return `\`\`\`json\n${JSON.stringify(ids.map((id) => ({ id, novelty: r(), feasibility: r(), impact: r(), note: "mock" })))}\n\`\`\``;
  }
}
