import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, request } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RoutedLlm } from "../src/adapters/router.ts";
import { createEgressProxy, type Decision, isAllowed, parseAllowList, seedHosts } from "../src/sandbox/egress_proxy.ts";
import { HistoryStore } from "../src/storage/history.ts";
import { withFileLock } from "../src/storage/lock.ts";
import { ROOT } from "./helpers.ts";

test("egress rules: names only, exact or wildcard, default ports", () => {
  const rules = parseAllowList("openrouter.ai, *.example.org, feeds.test:8443");
  assert.ok(isAllowed("openrouter.ai", 443, 443, rules));
  assert.ok(isAllowed("OpenRouter.AI.", 443, 443, rules));
  assert.ok(!isAllowed("openrouter.ai", 22, 443, rules), "other ports are denied");
  assert.ok(!isAllowed("evil-openrouter.ai", 443, 443, rules));
  assert.ok(isAllowed("api.example.org", 443, 443, rules));
  assert.ok(!isAllowed("example.org", 443, 443, rules), "a wildcard does not cover the apex");
  assert.ok(isAllowed("feeds.test", 8443, 443, rules));
  assert.ok(!isAllowed("1.1.1.1", 443, 443, parseAllowList("1.1.1.1")), "IP literals are always denied");
  assert.throws(() => parseAllowList("bad host!"), /invalid egress rule/);
  assert.deepEqual(seedHosts("sources:\n  - { id: a, kind: rss, url: 'https://www3.nhk.or.jp/rss/news/cat0.xml' }\n  - { id: b, kind: list, items: [x] }\n"), ["www3.nhk.or.jp"]);
});

test("egress proxy tunnels allowed CONNECTs, forwards allowed HTTP, and refuses everything else", async () => {
  const echo = createTcpServer((s) => s.pipe(s));
  const web = createServer((_req, res) => res.end("hello"));
  await Promise.all([new Promise<void>((r) => echo.listen(0, "127.0.0.1", r)), new Promise<void>((r) => web.listen(0, "127.0.0.1", r))]);
  const echoPort = (echo.address() as AddressInfo).port;
  const webPort = (web.address() as AddressInfo).port;
  const decisions: Decision[] = [];
  const proxy = createEgressProxy(parseAllowList(`localhost:${echoPort},localhost:${webPort}`), (d) => decisions.push(d));
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = (proxy.address() as AddressInfo).port;

  const tunnel = (target: string) =>
    new Promise<string>((resolve) => {
      const s = connect(proxyPort, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
      let buf = "";
      s.on("data", (d) => {
        buf += d.toString();
        if (buf.startsWith("HTTP/1.1 200") && buf.includes("\r\n\r\n") && !buf.includes("ping")) s.write("ping");
        if (buf.includes("ping") || buf.startsWith("HTTP/1.1 403")) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on("end", () => resolve(buf));
    });
  const httpVia = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: proxyPort, path: url, method: "GET" }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });

  try {
    assert.match(await tunnel(`localhost:${echoPort}`), /^HTTP\/1\.1 200[\s\S]*ping$/);
    assert.match(await tunnel("evil.test:443"), /^HTTP\/1\.1 403/);
    assert.match(await tunnel(`127.0.0.1:${echoPort}`), /^HTTP\/1\.1 403/, "IP literal");
    assert.deepEqual(await httpVia(`http://localhost:${webPort}/`), { status: 200, body: "hello" });
    assert.equal((await httpVia("http://evil.test/")).status, 403);
    assert.deepEqual(decisions.map((d) => d.allowed), [true, false, false, true, false]);
  } finally {
    proxy.close();
    echo.close();
    web.close();
  }
});

test("facet stats updates from several processes are not lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  const script = `
    import { HistoryStore } from ${JSON.stringify(join(ROOT, "src/storage/history.ts"))};
    const store = new HistoryStore(${JSON.stringify(dir)});
    for (let i = 0; i < 150; i++) store.updateStats((s) => ({ ...s, k: { trials: (s.k?.trials ?? 0) + 1, reward: 0 } }));
  `;
  const worker = () =>
    new Promise<number>((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("close", (c) => resolve(c ?? 1)));
  assert.deepEqual(await Promise.all([worker(), worker(), worker()]), [0, 0, 0]);
  assert.equal(new HistoryStore(dir).loadStats().k!.trials, 450);
});

test("a stale lock left by a crashed process is taken over; a held lock times out", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-stale-"));
  const path = join(dir, "x.json");
  assert.equal(withFileLock(path, () => withFileLock(path, () => 1, { timeoutMs: 1, staleMs: -1 })), 1, "a negative staleMs treats the held lock as stale");
  assert.throws(() => withFileLock(path, () => withFileLock(path, () => 1, { timeoutMs: 30 })), /could not lock/);
});

test("cooldowns are shared through model_health.json, keeping the later expiry", async () => {
  const store = new HistoryStore(mkdtempSync(join(tmpdir(), "health-")));
  let now = 1_000;
  const inner = { complete: async (m: string) => (m === "a" ? Promise.reject(new Error("402 insufficient")) : `ok:${m}`) };
  const cooldownMs = { rate_limited: 10, exhausted: 5_000, unavailable: 5_000, transient: 10 };
  const one = new RoutedLlm(inner, { fallbacks: ["b"], cooldownMs, now: () => now, persist: store.healthPersistence() });
  assert.equal(await one.complete("a", { system: "", user: "" }, { temperature: 0, maxTokens: 1 }), "ok:b");
  assert.deepEqual(store.loadModelHealth(now), { a: 6_000 });

  const calls: string[] = [];
  const two = new RoutedLlm({ complete: async (m) => (calls.push(m), `ok:${m}`) }, { fallbacks: ["b"], cooldownMs, now: () => now, persist: store.healthPersistence() });
  assert.equal(await two.complete("a", { system: "", user: "" }, { temperature: 0, maxTokens: 1 }), "ok:b", "a fresh router reads the saved cooldown");
  assert.deepEqual(calls, ["b"]);

  store.mergeModelHealth({ a: 2_000 }, now);
  assert.equal(store.loadModelHealth(now).a, 6_000, "an earlier expiry does not shorten the cooldown");
  now = 7_000;
  assert.deepEqual(store.loadModelHealth(now), {}, "expired entries are dropped");
});
