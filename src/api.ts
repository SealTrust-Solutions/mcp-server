// ---------------------------------------------------------------------------
// SealTrust public API client used by the MCP tools.
//
// Read-only by construction: the only HTTP verb ever issued is GET, against
// public, unauthenticated endpoints. No API key is sent or supported.
// ---------------------------------------------------------------------------

import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.sealtrust.io";

/**
 * The versioned prefix every request goes through.
 *
 * The unversioned copies of these routes are also served, and both forms are
 * mounted from the same routers, so they reach the same handlers. `/v1` is the
 * form a new integration should send, so it is the form this server sends.
 *
 * It is a constant and not an option on purpose: an operator who could turn it
 * off would eventually turn it off.
 */
export const API_PREFIX = "/v1";
export const DEFAULT_TIMEOUT_MS = 15_000;

/** The API answered with an HTTP error status (4xx / 5xx). */
export class ApiError extends Error {
  readonly status: number;
  /** Human-readable detail extracted from the JSON error body. */
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`SealTrust API error (${status}): ${detail}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

/** The API could not be reached at all (DNS, TLS, timeout, refused…). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | undefined>;
  /** "manual" is used by the GS1 resolver to capture the 302 Location. */
  redirect?: "follow" | "manual" | "error";
}

export interface ApiClientOptions {
  /** Base URL of the SealTrust API. Defaults to $SEALTRUST_API_URL or prod. */
  baseUrl?: string;
  /**
   * The address of the API as the PUBLIC knows it, used in the links a tool
   * hands back (e.g. `gs1_digital_link`). Defaults to
   * $SEALTRUST_PUBLIC_API_URL, then to `baseUrl`. It differs from `baseUrl`
   * only when the server reaches the API over a private network, as the
   * remote server does: an internal address in a link would mean nothing to
   * the person reading it.
   */
  publicBaseUrl?: string;
  /** Per-request timeout in ms. Defaults to $SEALTRUST_TIMEOUT_MS or 15000. */
  timeoutMs?: number;
  /** Injectable fetch, so tests can run without any network access. */
  fetchFn?: typeof fetch;
}

function envTimeout(): number | undefined {
  const raw = process.env.SEALTRUST_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function extractDetail(body: unknown, fallback: string): string {
  if (typeof body === "object" && body !== null) {
    const record = body as Record<string, unknown>;
    const detail = record.detail ?? record.error ?? record.message;
    if (typeof detail === "string" && detail.length > 0) return detail;
    if (detail !== undefined) return JSON.stringify(detail);
  }
  return fallback;
}

function trimSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export class ApiClient {
  readonly baseUrl: string;
  readonly publicBaseUrl: string;
  readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = trimSlashes(
      options.baseUrl ?? process.env.SEALTRUST_API_URL ?? DEFAULT_BASE_URL,
    );
    this.publicBaseUrl = trimSlashes(
      options.publicBaseUrl ?? process.env.SEALTRUST_PUBLIC_API_URL ?? this.baseUrl,
    );
    this.timeoutMs = options.timeoutMs ?? envTimeout() ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * GET a path on the SealTrust API.
   *
   * Throws {@link ApiError} for HTTP error statuses and {@link NetworkError}
   * for transport failures (timeout, DNS, refused connection). Callers can
   * therefore distinguish "the API said no / not found" from "the API could
   * not be reached", which matters a lot to agents.
   */
  async get(path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const url = new URL(this.baseUrl + API_PREFIX + path);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
    }
    const redirect = options.redirect ?? "follow";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // The timeout must cover the *whole* request/response cycle, headers AND
    // body. It is therefore only cleared in the outer finally, once the body
    // has been fully read, never as soon as the headers resolve.
    try {
      let response: Response;
      try {
        response = await this.fetchFn(url.toString(), {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": `sealtrust-mcp-server/${VERSION}`,
          },
          redirect,
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) {
          throw new NetworkError(
            `Request timed out after ${this.timeoutMs}ms: GET ${url.pathname}`,
          );
        }
        // The text goes back to the caller, so it is a fixed sentence naming
        // the API as the public knows it, plus the error's name. The raw
        // message is never passed on: it can carry the private address the
        // remote server uses ("getaddrinfo ENOTFOUND <host>"), which stays in
        // the operator's log.
        const name = err instanceof Error ? err.name : "unknown error";
        console.error(`[sealtrust-mcp-server] API unreachable at ${this.baseUrl}: ${name}`);
        throw new NetworkError(
          `Could not reach the SealTrust API at ${this.publicBaseUrl} (${name}).`,
        );
      }

      let body: unknown = null;
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("json")) {
        try {
          body = await response.json();
        } catch (err) {
          // A stalled body stream is aborted by the same timer → timeout.
          if (controller.signal.aborted) {
            throw new NetworkError(
              `Request timed out after ${this.timeoutMs}ms: GET ${url.pathname}`,
            );
          }
          // A malformed JSON payload must be classified, not leak as a raw
          // SyntaxError that escapes the caller's error handling.
          const message = err instanceof Error ? err.message : String(err);
          throw new ApiError(
            response.status,
            `invalid JSON response from ${url.pathname}: ${message}`,
          );
        }
      } else {
        const text = await response.text();
        body = text.length > 0 ? text : null;
      }

      // With redirect:"manual" a 3xx is the expected, successful outcome.
      if (redirect === "manual" && response.status >= 300 && response.status < 400) {
        return { status: response.status, headers: response.headers, body };
      }

      if (!response.ok) {
        throw new ApiError(
          response.status,
          extractDetail(body, response.statusText || `HTTP ${response.status}`),
        );
      }

      return { status: response.status, headers: response.headers, body };
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET a path and return the parsed JSON body. */
  async getJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.get(path, options);
    return response.body as T;
  }
}
