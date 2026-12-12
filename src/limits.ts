// ---------------------------------------------------------------------------
// Rate limits of the remote (Streamable HTTP) server.
//
// Two different questions, two different counters:
//
// 1. PER CLIENT: how many tool calls one caller may make. Keyed on the
//    caller's address as the edge proxy states it. This keeps one caller from
//    spending the whole budget of point 2 on its own.
//
// 2. UPSTREAM, for everybody at once: every call this server makes reaches the
//    SealTrust API from ONE address, the container's. The API counts per
//    address, so all the users of the remote server share the API's public
//    ceiling between them. This budget stays below that ceiling, so the API
//    never has to refuse us, and the caller gets a clear answer from here
//    instead of a 429 from further down.
//
// Both are fixed windows, like the API's own limiter: a counter per key that
// restarts when its window has elapsed. Counters live in memory, which is
// right for ONE container; a second replica would double every figure.
// ---------------------------------------------------------------------------

/** The API's public ceilings, per address and per minute, for the families
 *  the tools call: 600 for the public reads (/passport, /resolve,
 *  /certificate and the GS1 resolver /01). /timeline is a public read too,
 *  but the API holds the chain read it makes on a cache miss at 120
 *  (CHAIN_READ_RATE_LIMIT), and the hosted server's callers ask about many
 *  different products, so nearly every call of ours is a miss: 120 here.
 *  These are the figures the public documentation gives; a repository test
 *  fails if the API's own values and these drift apart. */
export const API_CEILINGS_PER_MINUTE: Readonly<Record<string, number>> = {
  "/passport": 600,
  "/resolve": 600,
  "/certificate": 600,
  "/timeline": 120,
  "/01": 600,
};

/** Share of the API ceiling the remote server allows itself. The rest is
 *  headroom: the API's window and ours do not start at the same instant, so
 *  two windows of ours can overlap one of the API's. */
export const UPSTREAM_SHARE = 0.8;

/** Any other path (none today): the strictest ceiling, so a new tool that
 *  calls a family nobody listed here is held low rather than not at all. */
export const UNKNOWN_FAMILY_CEILING = 60;

export interface Decision {
  allowed: boolean;
  /** Seconds until the window of this key restarts (0 when allowed). */
  retryAfterSeconds: number;
}

/** A fixed-window counter per key. */
export class WindowLimiter {
  private readonly counters = new Map<string, { start: number; count: number }>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): Decision {
    const now = this.now();
    let counter = this.counters.get(key);
    if (!counter || now - counter.start >= this.windowMs) {
      counter = { start: now, count: 0 };
      this.counters.set(key, counter);
      this.prune(now);
    }
    if (counter.count >= this.limit) {
      const retry = Math.max(1, Math.ceil((counter.start + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds: retry };
    }
    counter.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Number of keys held. Exposed for the test that bounds memory. */
  get size(): number {
    return this.counters.size;
  }

  // Memory stays bounded by the number of keys seen in ONE window: expired
  // counters are dropped whenever a new window opens, once the map is large.
  private prune(now: number): void {
    if (this.counters.size < 1024) return;
    for (const [key, counter] of this.counters) {
      if (now - counter.start >= this.windowMs) this.counters.delete(key);
    }
  }
}

/** The API family a path belongs to, as the API's limiter groups it. */
export function apiFamily(pathname: string): string {
  const path = pathname.replace(/^\/v1(?=\/)/, "");
  if (path === "/01" || path.startsWith("/01/")) return "/01";
  for (const family of ["/passport", "/resolve", "/certificate", "/timeline"]) {
    if (path === family || path.startsWith(`${family}/`)) return family;
  }
  return "other";
}

export function upstreamCeiling(family: string, share = UPSTREAM_SHARE): number {
  const api = API_CEILINGS_PER_MINUTE[family] ?? UNKNOWN_FAMILY_CEILING;
  return Math.max(1, Math.floor(api * share));
}

/** The budget the whole remote server spends on the API, per family. */
export class UpstreamBudget {
  private readonly limiters = new Map<string, WindowLimiter>();

  constructor(
    private readonly share = UPSTREAM_SHARE,
    private readonly now: () => number = Date.now,
  ) {}

  take(pathname: string): Decision & { family: string } {
    const family = apiFamily(pathname);
    let limiter = this.limiters.get(family);
    if (!limiter) {
      limiter = new WindowLimiter(upstreamCeiling(family, this.share), 60_000, this.now);
      this.limiters.set(family, limiter);
    }
    return { family, ...limiter.take("all") };
  }
}

/**
 * A fetch that spends the upstream budget before calling the API. When the
 * budget is spent it answers a 429 ITSELF, without calling the API: the tool
 * then reports "SealTrust API error (429): ..." exactly as it would for a
 * refusal from the API, and the message says it is this server's share.
 */
export function budgetedFetch(budget: UpstreamBudget, inner: typeof fetch = fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const decision = budget.take(url.pathname);
    if (!decision.allowed) {
      return new Response(
        JSON.stringify({
          detail:
            "The public SealTrust MCP server has used its share of the API's rate " +
            `limit for this minute. Retry in ${decision.retryAfterSeconds} s.`,
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": String(decision.retryAfterSeconds),
          },
        },
      );
    }
    return inner(input, init);
  }) as typeof fetch;
}
