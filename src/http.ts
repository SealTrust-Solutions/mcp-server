// ---------------------------------------------------------------------------
// Remote MCP server: the SAME tools over Streamable HTTP.
//
// The tools, their descriptions and the server instructions come from
// `createServer()` in server.ts, exactly as for stdio. This file adds only the
// transport and what a public endpoint needs around it: Host and Origin
// checks, CORS, a body cap, timeouts, rate limits and a health route. A test
// lists the tools over both transports and fails if they differ.
//
// Stateless: every POST builds a fresh server and transport and forgets them
// once answered. No session id is issued, so nothing is kept between requests
// and a restart loses nothing. GET (a server-initiated event stream) and
// DELETE (closing a session) therefore have no meaning and answer 405.
// ---------------------------------------------------------------------------

import {
  createServer as createNodeServer,
  type IncomingMessage,
  type Server as NodeServer,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { ApiClient } from "./api.js";
import { budgetedFetch, UpstreamBudget, WindowLimiter } from "./limits.js";
import { createServer } from "./server.js";
import { TOOLS } from "./tools.js";
import { VERSION } from "./version.js";

export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/health";
export const DOCS_URL = "https://docs.sealtrust.io/mcp";

/** Browser origins of the two assistants the remote server is published for.
 *  Their connectors call from the vendor's servers and usually send no Origin
 *  at all; these are accepted in case a call comes from their web page. */
export const DEFAULT_ALLOWED_ORIGINS = [
  "https://claude.ai",
  "https://claude.com",
  "https://chatgpt.com",
  "https://chat.openai.com",
];

export const DEFAULT_ALLOWED_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export interface HttpServerOptions {
  /** Host names (no port) the MCP route answers for. DNS rebinding guard. */
  allowedHosts?: string[];
  /** Exact browser origins allowed to call. A request with no Origin is a
   *  non-browser client and is allowed; one with any other Origin is refused. */
  allowedOrigins?: string[];
  /** Peers whose `X-Real-IP` header is believed (the edge proxy). From any
   *  other peer the header is ignored and the socket address is the client. */
  trustedProxies?: string[];
  /** Tool calls one client may make per minute. */
  toolCallsPerClientPerMinute?: number;
  /** Largest accepted request body, in bytes. */
  maxBodyBytes?: number;
  /** Requests handled at the same time; beyond, 503. */
  maxInFlight?: number;
  /** Whole-request deadline (headers, body and answer), in ms. */
  requestTimeoutMs?: number;
  /** Share of the API's public ceiling this server allows itself. */
  upstreamShare?: number;
  /** Injected API client (tests). By default one is built whose fetch spends
   *  the upstream budget first. */
  api?: ApiClient;
  /** One structured line per request. Never given an address or a payload. */
  log?: (line: Record<string, unknown>) => void;
  now?: () => number;
}

export const DEFAULTS = {
  toolCallsPerClientPerMinute: 120,
  maxBodyBytes: 64 * 1024,
  maxInFlight: 64,
  requestTimeoutMs: 30_000,
};

const TOOL_NAMES = new Set<string>(TOOLS.map((tool) => tool.name));

function stripPort(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end >= 0 ? value.slice(0, end + 1) : value;
  }
  const colon = value.indexOf(":");
  return colon >= 0 ? value.slice(0, colon) : value;
}

function normaliseAddress(address: string | undefined): string {
  if (!address) return "unknown";
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

/** Who the caller is, for the per-client cap. */
export function clientKey(req: IncomingMessage, trustedProxies: ReadonlySet<string>): string {
  const peer = normaliseAddress(req.socket.remoteAddress);
  if (trustedProxies.has(peer)) {
    const stated = req.headers["x-real-ip"];
    if (typeof stated === "string" && isIP(stated.trim()) !== 0) {
      return normaliseAddress(stated.trim());
    }
  }
  return peer;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function rpcError(code: number, message: string, id: unknown = null) {
  return { jsonrpc: "2.0", error: { code, message }, id };
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return; // drained and dropped, never held in memory
      size += chunk.length;
      if (size > limit) {
        // Refuse now, and keep reading into nothing: destroying the socket
        // mid-upload makes the client see a reset instead of the 413. The
        // header deadline and `requestTimeout` still bound the upload.
        tooLarge = true;
        chunks.length = 0;
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** The JSON-RPC methods of a body, and the tool names it calls. Only names
 *  this server publishes are kept: anything else is logged as "unknown", so a
 *  caller cannot write free text into our logs. */
function describe(messages: unknown[]): { rpc: string[]; tools: string[]; toolCalls: number } {
  const rpc: string[] = [];
  const tools: string[] = [];
  let toolCalls = 0;
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const record = message as Record<string, unknown>;
    const method = typeof record.method === "string" ? record.method : "response";
    rpc.push(/^[a-z_/]{1,40}$/i.test(method) ? method : "unknown");
    if (method === "tools/call") {
      toolCalls += 1;
      const params = record.params as Record<string, unknown> | undefined;
      const name = typeof params?.name === "string" ? params.name : "";
      tools.push(TOOL_NAMES.has(name) ? name : "unknown");
    }
  }
  return { rpc, tools, toolCalls };
}

export interface RemoteServer {
  server: NodeServer;
  /** The per-client limiter, exposed for tests. */
  perClient: WindowLimiter;
}

export function createHttpServer(options: HttpServerOptions = {}): RemoteServer {
  const now = options.now ?? Date.now;
  const allowedHosts = new Set(
    (options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS).map((host) => stripPort(host)),
  );
  const allowedOrigins = new Set(
    (options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS).map((o) => o.toLowerCase()),
  );
  const trustedProxies = new Set((options.trustedProxies ?? []).map(normaliseAddress));
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULTS.maxBodyBytes;
  const maxInFlight = options.maxInFlight ?? DEFAULTS.maxInFlight;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;
  const perClient = new WindowLimiter(
    options.toolCallsPerClientPerMinute ?? DEFAULTS.toolCallsPerClientPerMinute,
    60_000,
    now,
  );
  const api =
    options.api ??
    new ApiClient({
      fetchFn: budgetedFetch(new UpstreamBudget(options.upstreamShare, now)),
    });
  const log =
    options.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));

  let inFlight = 0;

  async function handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    facts: Record<string, unknown>,
  ): Promise<void> {
    // DNS rebinding: a page that rebinds its own name onto our address still
    // sends ITS name as Host. Only the names we serve are answered.
    if (!allowedHosts.has(stripPort(req.headers.host ?? ""))) {
      facts.refused = "host";
      sendJson(res, 403, rpcError(-32000, "Forbidden: unknown host."));
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
      facts.refused = "origin";
      sendJson(res, 403, rpcError(-32000, "Forbidden: origin not allowed."));
      return;
    }
    if (origin !== undefined) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-expose-headers", "Mcp-Session-Id, Mcp-Protocol-Version");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers":
          "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }
    if (req.method !== "POST") {
      sendJson(
        res,
        405,
        rpcError(-32000, "Method not allowed: this server is stateless, use POST."),
        { allow: "POST, OPTIONS" },
      );
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        facts.refused = "body_size";
        sendJson(res, 413, rpcError(-32600, `Request body larger than ${maxBodyBytes} bytes.`), {
          connection: "close",
        });
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, rpcError(-32700, "Parse error: the body is not JSON."));
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const { rpc, tools, toolCalls } = describe(messages);
    facts.rpc = rpc;
    if (tools.length > 0) facts.tools = tools;

    // Per-client cap, on tool calls only: they are what reaches the API.
    // `initialize` and `tools/list` cost nothing upstream, and the edge already
    // bounds the raw request rate.
    if (toolCalls > 0) {
      const key = clientKey(req, trustedProxies);
      for (let i = 0; i < toolCalls; i += 1) {
        const decision = perClient.take(key);
        if (!decision.allowed) {
          facts.refused = "client_rate";
          const first = messages[0] as Record<string, unknown> | undefined;
          sendJson(
            res,
            429,
            rpcError(
              -32000,
              `Rate limit: at most ${perClient.limit} tool calls per minute per client. ` +
                `Retry in ${decision.retryAfterSeconds} s.`,
              first && "id" in first ? first.id : null,
            ),
            { "retry-after": String(decision.retryAfterSeconds) },
          );
          return;
        }
      }
    }

    const server = createServer(api);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  }

  const server = createNodeServer((req, res) => {
    const started = now();
    const path = (req.url ?? "/").split("?")[0];
    // What is logged: method, path WITHOUT the query string, status, duration,
    // the JSON-RPC methods and the tool names. Never an address (the edge
    // proxy keeps those, for 30 days) and never an argument.
    const facts: Record<string, unknown> = { method: req.method, path };
    res.on("finish", () => {
      log({ event: "mcp_http", ...facts, status: res.statusCode, ms: now() - started });
    });

    if (path === HEALTH_PATH && (req.method === "GET" || req.method === "HEAD")) {
      sendJson(res, 200, { status: "ok", name: "sealtrust", version: VERSION });
      return;
    }
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(
        `SealTrust MCP server ${VERSION} (public, read-only).\n` +
          `MCP endpoint: POST ${MCP_PATH} (Streamable HTTP).\nDocumentation: ${DOCS_URL}\n`,
      );
      return;
    }
    if (path !== MCP_PATH && path !== `${MCP_PATH}/`) {
      sendJson(res, 404, { detail: "Not found" });
      return;
    }

    if (inFlight >= maxInFlight) {
      facts.refused = "busy";
      sendJson(res, 503, rpcError(-32000, "Server busy, retry shortly."), { "retry-after": "1" });
      return;
    }
    inFlight += 1;
    res.on("close", () => {
      inFlight -= 1;
    });
    handleMcp(req, res, facts).catch((err: unknown) => {
      facts.error = err instanceof Error ? err.name : "unknown";
      sendJson(res, 500, rpcError(-32603, "Internal error."));
    });
  });

  // Whole-request deadline, and the header deadline below it, so a client that
  // trickles bytes cannot hold a slot. Keep-alive is LONGER than the edge
  // proxy's idle timeout (Caddyfile: `keepalive 30s`), so it is always the
  // proxy that closes an idle connection, never this server under its feet.
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = Math.min(10_000, requestTimeoutMs);
  server.keepAliveTimeout = 65_000;

  return { server, perClient };
}

function listFromEnv(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Options read from the environment (see the README for each variable). */
export function httpOptionsFromEnv(): HttpServerOptions {
  const extraOrigins = listFromEnv("MCP_ALLOWED_ORIGINS") ?? [];
  return {
    allowedHosts: listFromEnv("MCP_ALLOWED_HOSTS"),
    allowedOrigins: [...DEFAULT_ALLOWED_ORIGINS, ...extraOrigins],
    trustedProxies: listFromEnv("MCP_TRUSTED_PROXIES"),
    toolCallsPerClientPerMinute: numberFromEnv("MCP_TOOL_CALLS_PER_CLIENT_PER_MINUTE"),
  };
}

export async function runHttp(): Promise<void> {
  const port = numberFromEnv("MCP_HTTP_PORT") ?? 8080;
  const bind = process.env.MCP_HTTP_HOST ?? "127.0.0.1";
  const { server } = createHttpServer(httpOptionsFromEnv());
  await new Promise<void>((resolve) => server.listen(port, bind, resolve));
  console.log(
    JSON.stringify({ event: "mcp_http_ready", version: VERSION, port, path: MCP_PATH }),
  );
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
