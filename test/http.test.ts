// ST-1147. The remote server: the same tools as stdio, over Streamable HTTP,
// with the guards a public endpoint needs. Everything runs on 127.0.0.1 with a
// mocked SealTrust API; nothing leaves the machine.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  createServer as createNodeServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server as NodeServer,
} from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { ApiClient } from "../src/api.js";
import { createHttpServer, type HttpServerOptions } from "../src/http.js";
import {
  API_CEILINGS_PER_MINUTE,
  apiFamily,
  budgetedFetch,
  UpstreamBudget,
  upstreamCeiling,
  WindowLimiter,
} from "../src/limits.js";
import { callTool, TOOLS } from "../src/tools.js";
import { CERTIFICATE_BODY, RESOLVE_BODY, UID_HASH } from "./fixtures.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// .test-build/test -> packages/mcp-server -> repository root
const PACKAGE_ROOT = join(HERE, "..", "..");
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const STDIO_ENTRY = join(HERE, "..", "src", "index.js");

const servers: NodeServer[] = [];
after(async () => {
  await Promise.all(
    servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

async function listen(server: NodeServer): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** A fake SealTrust API on a real socket, recording the paths it serves. */
async function mockApi(): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createNodeServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    seen.push(path);
    const body =
      path === `/v1/resolve/${UID_HASH}`
        ? RESOLVE_BODY
        : path === `/v1/certificate/${UID_HASH}`
          ? CERTIFICATE_BODY
          : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { detail: "Not found" }));
  });
  return { url: await listen(server), seen };
}

interface Remote {
  url: string;
  logs: Record<string, unknown>[];
  apiSeen: string[];
}

async function remote(options: HttpServerOptions = {}): Promise<Remote> {
  const api = await mockApi();
  const logs: Record<string, unknown>[] = [];
  const { server } = createHttpServer({
    api: new ApiClient({ baseUrl: api.url, publicBaseUrl: "https://api.sealtrust.io" }),
    log: (line) => logs.push(line),
    ...options,
  });
  return { url: await listen(server), logs, apiSeen: api.seen };
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "st1147-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A raw request, with the freedom to set Host (fetch does not allow it). */
function raw(
  url: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        method: options.method ?? "POST",
        path: options.path ?? "/mcp",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function toolCall(id: number, identifier = UID_HASH): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "verify_product", arguments: { identifier } },
  });
}

// ---------------------------------------------------------------------------
// One registry, two transports
// ---------------------------------------------------------------------------

test("HTTP and stdio announce the same tools, instructions and version", async () => {
  const { url } = await remote();
  const http = await connect(url);
  const stdio = new Client({ name: "st1147-test", version: "0.0.0" });
  // The stdio server lists tools without calling the API, so the real default
  // URL is never contacted.
  await stdio.connect(
    new StdioClientTransport({ command: process.execPath, args: [STDIO_ENTRY], stderr: "ignore" }),
  );
  try {
    const overHttp = await http.listTools();
    const overStdio = await stdio.listTools();
    assert.ok(overHttp.tools.length > 0);
    assert.deepEqual(overHttp.tools, overStdio.tools);
    assert.deepEqual(
      overHttp.tools.map((t) => t.name),
      TOOLS.map((t) => t.name),
    );
    assert.equal(http.getInstructions(), stdio.getInstructions());
    assert.deepEqual(http.getServerVersion(), stdio.getServerVersion());
  } finally {
    await http.close();
    await stdio.close();
  }
});

// ---------------------------------------------------------------------------
// End to end: initialize -> tools/list -> tools/call
// ---------------------------------------------------------------------------

test("initialize, tools/list and tools/call against a mocked API", async () => {
  const { url, apiSeen } = await remote();
  const client = await connect(url);
  try {
    assert.equal(client.getServerVersion()?.name, "sealtrust");
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "verify_product"));

    const result = (await client.callTool({
      name: "verify_product",
      arguments: { identifier: UID_HASH },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(result.isError, undefined);
    const body = (JSON.parse(result.content[0].text) as { result: Record<string, unknown> }).result;
    assert.equal(body.status, "registered");
    assert.deepEqual(apiSeen, [`/v1/resolve/${UID_HASH}`, `/v1/certificate/${UID_HASH}`]);
  } finally {
    await client.close();
  }
});

test("a link handed back names the public API, not the private address", async () => {
  const api = new ApiClient({
    baseUrl: "http://api:8000",
    publicBaseUrl: "https://api.sealtrust.io/",
    fetchFn: (async (input: string | URL) =>
      new URL(String(input)).pathname.startsWith("/v1/01/")
        ? new Response(null, { status: 302, headers: { location: "https://sealtrust.io/p/X" } })
        : new Response(JSON.stringify({ detail: "Not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
  });
  const result = await callTool(api, "resolve_gs1", { gtin: "03614280000000" });
  const body = (JSON.parse(result.content[0].text) as { result: Record<string, unknown> }).result;
  assert.equal(body.gs1_digital_link, "https://api.sealtrust.io/01/03614280000000");
});

// ---------------------------------------------------------------------------
// Origin, Host, method, size
// ---------------------------------------------------------------------------

test("an unknown Origin is refused, a listed one gets CORS, none is a plain client", async () => {
  const { url } = await remote();
  const init = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  });

  const evil = await raw(url, {
    headers: { ...MCP_HEADERS, origin: "https://evil.example" },
    body: init,
  });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers["access-control-allow-origin"], undefined);

  const claude = await raw(url, {
    headers: { ...MCP_HEADERS, origin: "https://claude.ai" },
    body: init,
  });
  assert.equal(claude.status, 200);
  assert.equal(claude.headers["access-control-allow-origin"], "https://claude.ai");

  const preflight = await raw(url, {
    method: "OPTIONS",
    headers: { origin: "https://chatgpt.com", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.match(String(preflight.headers["access-control-allow-headers"]), /Mcp-Protocol-Version/);

  const plain = await raw(url, { headers: MCP_HEADERS, body: init });
  assert.equal(plain.status, 200);
});

test("a Host the server does not serve is refused (DNS rebinding)", async () => {
  const { url } = await remote({ allowedHosts: ["mcp.sealtrust.io"] });
  const rebound = await raw(url, {
    headers: { ...MCP_HEADERS, host: "attacker.example" },
    body: toolCall(1),
  });
  assert.equal(rebound.status, 403);
  const ours = await raw(url, {
    headers: { ...MCP_HEADERS, host: "mcp.sealtrust.io" },
    body: toolCall(1),
  });
  assert.equal(ours.status, 200);
  // The health route answers whatever the Host: the container probes localhost.
  const health = await raw(url, { method: "GET", path: "/health" });
  assert.equal(health.status, 200);
  assert.equal((JSON.parse(health.body) as { status: string }).status, "ok");
});

test("GET and DELETE on the endpoint answer 405, an oversized body 413", async () => {
  const { url } = await remote({ maxBodyBytes: 1024 });
  for (const method of ["GET", "DELETE"]) {
    const response = await raw(url, { method, headers: { accept: "text/event-stream" } });
    assert.equal(response.status, 405, method);
  }
  const big = await raw(url, {
    headers: MCP_HEADERS,
    body: toolCall(1, "X".repeat(2048)),
  });
  assert.equal(big.status, 413);
});

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

test("the per-client cap answers 429 with Retry-After, per stated address", async () => {
  const { url, apiSeen } = await remote({
    toolCallsPerClientPerMinute: 2,
    trustedProxies: ["127.0.0.1"],
  });
  const from = (ip: string) => ({ ...MCP_HEADERS, "x-real-ip": ip });
  assert.equal((await raw(url, { headers: from("203.0.113.5"), body: toolCall(1) })).status, 200);
  assert.equal((await raw(url, { headers: from("203.0.113.5"), body: toolCall(2) })).status, 200);
  const before = apiSeen.length;
  const third = await raw(url, { headers: from("203.0.113.5"), body: toolCall(3) });
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers["retry-after"]) >= 1);
  assert.equal(apiSeen.length, before, "a refused call must not reach the API");
  // Another caller behind the same proxy keeps its own allowance.
  assert.equal((await raw(url, { headers: from("203.0.113.6"), body: toolCall(4) })).status, 200);
});

test("X-Real-IP from a peer that is not the proxy is ignored", async () => {
  const { url } = await remote({ toolCallsPerClientPerMinute: 1, trustedProxies: [] });
  const one = await raw(url, {
    headers: { ...MCP_HEADERS, "x-real-ip": "198.51.100.1" },
    body: toolCall(1),
  });
  assert.equal(one.status, 200);
  // A forged, different address does not buy a new allowance.
  const two = await raw(url, {
    headers: { ...MCP_HEADERS, "x-real-ip": "198.51.100.2" },
    body: toolCall(2),
  });
  assert.equal(two.status, 429);
});

test("listing tools does not spend the per-client cap", async () => {
  const { url } = await remote({ toolCallsPerClientPerMinute: 1 });
  const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await raw(url, { headers: MCP_HEADERS, body: list })).status, 200);
  }
  assert.equal((await raw(url, { headers: MCP_HEADERS, body: toolCall(2) })).status, 200);
});

test("the upstream budget answers 429 itself once the share is spent", async () => {
  let calls = 0;
  const inner = (async () => {
    calls += 1;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let clock = 0;
  const budget = new UpstreamBudget(0.8, () => clock);
  const fetchFn = budgetedFetch(budget, inner);
  // The timeline: 120 chain reads a minute at the API on a cache miss
  // (ST-1008), nearly every hosted call, so 96 for us.
  for (let i = 0; i < 96; i += 1) {
    const ok = await fetchFn("http://api:8000/v1/timeline/X");
    assert.equal(ok.status, 200);
  }
  const refused = await fetchFn("http://api:8000/v1/timeline/X");
  assert.equal(refused.status, 429);
  assert.equal(calls, 96, "the 97th call must not reach the API");
  // Another family has its own counter.
  assert.equal((await fetchFn("http://api:8000/v1/passport/X")).status, 200);
  // A new window restores the allowance.
  clock += 60_000;
  assert.equal((await fetchFn("http://api:8000/v1/timeline/X")).status, 200);

});

// Runs only inside the SealTrust monorepo, where the API source sits next to this package.
test("the upstream ceilings follow the API's own public limits", { skip: !existsSync(join(REPO_ROOT, "backend/fastapi/app/rate_limits.py")) }, () => {
  const source = readFileSync(join(REPO_ROOT, "backend/fastapi/app/rate_limits.py"), "utf8");
  const publicRead = /^PUBLIC_READ_RATE_LIMIT = (\d+)$/m.exec(source);
  assert.ok(publicRead, "PUBLIC_READ_RATE_LIMIT not found in rate_limits.py");
  const chainRead = /^CHAIN_READ_RATE_LIMIT = (\d+)$/m.exec(source);
  assert.ok(chainRead, "CHAIN_READ_RATE_LIMIT not found in rate_limits.py");
  // ST-1008: the GS1 resolver and the timeline are public read families; the
  // timeline's budget follows the chain reads it makes on a cache miss.
  for (const family of ["/passport", "/resolve", "/certificate", "/01/", "/timeline"]) {
    assert.ok(source.includes(`"${family}": (`), `${family} is no longer a read family`);
  }
  for (const family of ["/passport", "/resolve", "/certificate", "/01"]) {
    assert.equal(API_CEILINGS_PER_MINUTE[family], Number(publicRead[1]), family);
  }
  assert.equal(API_CEILINGS_PER_MINUTE["/timeline"], Number(chainRead[1]));
  assert.equal(upstreamCeiling("/passport"), 480);
  assert.equal(upstreamCeiling("/01"), 480);
  assert.equal(upstreamCeiling("/timeline"), 96);
});

test("every API path the tools call belongs to a known family", () => {
  // Code lines only: comments quote paths the tools do not call (`/p/{serial}`).
  const code = readFileSync(join(PACKAGE_ROOT, "src", "tools.ts"), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const paths = [...code.matchAll(/`(\/[a-z0-9]+)\//g)].map((m) => m[1]);
  assert.ok(paths.length >= 6);
  for (const path of paths) {
    assert.notEqual(apiFamily(`${path}/x`), "other", `${path} has no upstream ceiling`);
  }
});

test("a limiter forgets expired keys instead of growing for ever", () => {
  let clock = 0;
  const limiter = new WindowLimiter(1, 1000, () => clock);
  for (let i = 0; i < 2000; i += 1) limiter.take(`k${i}`);
  clock += 1000;
  limiter.take("fresh");
  assert.ok(limiter.size < 10, `still ${limiter.size} keys`);
});

// ---------------------------------------------------------------------------
// Logs and path safety
// ---------------------------------------------------------------------------

test("logs carry no address and no argument", async () => {
  const { url, logs } = await remote({ trustedProxies: ["127.0.0.1"] });
  const response = await raw(url, {
    path: "/mcp?debug=SECRETQUERY",
    headers: { ...MCP_HEADERS, "x-real-ip": "203.0.113.77" },
    body: toolCall(1, "SECRETSERIAL"),
  });
  assert.equal(response.status, 200);
  const text = JSON.stringify(logs);
  assert.ok(logs.length >= 1);
  for (const secret of ["203.0.113.77", "127.0.0.1", "SECRETSERIAL", "SECRETQUERY"]) {
    assert.ok(!text.includes(secret), `the log carries ${secret}: ${text}`);
  }
  assert.deepEqual(logs.at(-1)?.tools, ["verify_product"]);
});

test("an identifier '.' or '..' never moves the request to another route", async () => {
  const seen: string[] = [];
  const api = new ApiClient({
    baseUrl: "http://api:8000",
    fetchFn: (async (input: string | URL) => {
      seen.push(new URL(String(input)).pathname);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  for (const identifier of [".", ".."]) {
    for (const name of ["get_product_history", "get_passport", "get_certificate", "verify_product"]) {
      const result = await callTool(api, name, { identifier });
      assert.equal(result.isError, true, `${name}(${identifier})`);
    }
    const gs1 = await callTool(api, "resolve_gs1", { gtin: identifier, serial: "X" });
    assert.equal(gs1.isError, true);
  }
  assert.deepEqual(seen, []);
});
