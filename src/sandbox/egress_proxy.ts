/**
 * 外向き通信の許可リスト付き転送プロキシ（設計: docs/security-throughput-plan.md S4 の egress）。
 * アプリのコンテナは外へ出られない内部ネットワークにだけ置き、HTTPS_PROXY でこのプロキシを通す。
 * 許可するのは名前で指定したホストだけ。IP アドレスの直指定や、許可リストに無いポートは拒否する。
 *
 *   EGRESS_ALLOW="openrouter.ai,*.openrouter.ai" node src/sandbox/egress_proxy.ts
 *
 * config/seeds.yaml の rss ソースのホストは自動で許可に加える（EGRESS_SEEDS=0 で無効）。
 */
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, isIP } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { parseSeeds } from "../harness/config.ts";

export type EgressRule = { host: string; wildcard: boolean; port: number | null };

/** `host`、`*.host`、`host:port` をカンマ区切りで。ポートを省いたら HTTPS は 443、HTTP は 80 だけを許す。 */
export function parseAllowList(spec: string): EgressRule[] {
  return spec
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((entry) => {
      const m = /^(\*\.)?([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(entry);
      if (!m) throw new Error(`invalid egress rule: ${entry}`);
      return { host: m[2]!, wildcard: Boolean(m[1]), port: m[3] ? Number(m[3]) : null };
    });
}

export function isAllowed(host: string, port: number, defaultPort: number, rules: readonly EgressRule[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (isIP(h.replace(/^\[|\]$/g, "")) !== 0) return false;
  return rules.some((r) => (r.wildcard ? h.endsWith(`.${r.host}`) : h === r.host) && port === (r.port ?? defaultPort));
}

/** seeds.yaml の rss ソースのホスト。 */
export function seedHosts(seedsYaml: string): string[] {
  return parseSeeds(parse(seedsYaml)).sources.flatMap((s) => (s.kind === "rss" ? [new URL(s.url).hostname] : []));
}

export type Decision = { method: string; host: string; port: number; allowed: boolean };

export function createEgressProxy(rules: readonly EgressRule[], log: (d: Decision) => void = () => {}): Server {
  const server = createServer((req, res) => {
    // 平文 HTTP は絶対 URI の転送だけを扱う。
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("absolute URI required\n");
      return;
    }
    const port = Number(url.port || 80);
    const allowed = url.protocol === "http:" && isAllowed(url.hostname, port, 80, rules);
    log({ method: req.method ?? "GET", host: url.hostname, port, allowed });
    if (!allowed) {
      res.writeHead(403).end("egress denied\n");
      return;
    }
    const upstream = httpRequest({ host: url.hostname, port, path: `${url.pathname}${url.search}`, method: req.method, headers: { ...req.headers, host: url.host } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end("upstream error\n"));
    req.pipe(upstream);
  });

  server.on("connect", (req, socket, head) => {
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
    const host = m?.[1] ?? "";
    const port = Number(m?.[2] ?? 0);
    const allowed = m !== null && isAllowed(host, port, 443, rules);
    log({ method: "CONNECT", host, port, allowed });
    if (!allowed) {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const upstream = connect(port, host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => (upstream.destroy(), socket.destroy());
    upstream.on("error", () => (socket.writable ? socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n") : close()));
    socket.on("error", close);
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rules = parseAllowList(process.env.EGRESS_ALLOW ?? "openrouter.ai");
  if (process.env.EGRESS_SEEDS !== "0") {
    const seeds = join(fileURLToPath(new URL("../../", import.meta.url)), "config", "seeds.yaml");
    rules.push(...seedHosts(readFileSync(seeds, "utf8")).map((host) => ({ host, wildcard: false, port: null })));
  }
  const port = Number(process.env.EGRESS_PORT ?? 3128);
  createEgressProxy(rules, (d) => process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), ...d })}\n`)).listen(port, () => {
    process.stderr.write(`egress proxy on :${port}, allow ${rules.map((r) => `${r.wildcard ? "*." : ""}${r.host}${r.port ? `:${r.port}` : ""}`).join(", ")}\n`);
  });
}
