// Unit tests for the six MCP tool handlers, with fetch fully mocked.
// Each tool covers: happy path, unknown product (404) and network failure.

import assert from "node:assert/strict";
import { test } from "node:test";

import { API_PREFIX, ApiClient } from "../src/api.js";
import { callTool, TOOLS, UNTRUSTED_NOTICE, type ToolResult } from "../src/tools.js";
import {
  CERTIFICATE_BODY,
  PASSPORT_BODY,
  PASSPORT_JSONLD_BODY,
  PROOF_BODY,
  RESOLVE_BODY,
  REVOKED_CERTIFICATE_BODY,
  UID_HASH,
  VC_VERIFY_BODY,
} from "./fixtures.js";

const BASE = "https://api.test.local";

interface Route {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Paths seen by the mock `fetch`, in order. Used to prove the /v1 prefix. */
const seenPaths: string[] = [];

/** Mock fetch that matches on `pathname` (query ignored). */
function mockFetch(routes: Record<string, Route>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seenPaths.push(url.pathname);
    // Tests declare LOGICAL, unversioned paths (`/passport/x`). The `/v1`
    // prefix is stripped here to keep the route tables readable, and it is
    // checked separately, on the real URL, by the dedicated test below:
    // otherwise stripping it here would mean never testing it.
    const logical = url.pathname.startsWith(API_PREFIX)
      ? url.pathname.slice(API_PREFIX.length)
      : url.pathname;
    const route = routes[logical];
    if (!route) {
      return new Response(JSON.stringify({ detail: "Not Found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    const status = route.status ?? 200;
    const isRedirect = status >= 300 && status < 400;
    return new Response(isRedirect ? null : JSON.stringify(route.body ?? {}), {
      status,
      headers: {
        ...(isRedirect ? {} : { "content-type": "application/json" }),
        ...route.headers,
      },
    });
  }) as typeof fetch;
}

function client(routes: Record<string, Route>): ApiClient {
  return new ApiClient({ baseUrl: BASE, fetchFn: mockFetch(routes) });
}

function offlineClient(): ApiClient {
  return new ApiClient({
    baseUrl: BASE,
    fetchFn: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
}

/** The `result` of the untrusted envelope, once its notice is checked. */
function parse(result: ToolResult): Record<string, unknown> {
  assert.equal(result.isError, undefined);
  const body = JSON.parse(result.content[0].text) as Record<string, unknown>;
  assert.equal(body.notice, UNTRUSTED_NOTICE);
  return body.result as Record<string, unknown>;
}

const NOT_FOUND: Route = { status: 404, body: { detail: "Product not found" } };

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

test("exposes exactly the documented tools, in order", () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    [
      "verify_product",
      "get_passport",
      "get_passport_proof",
      "get_product_history",
      "get_certificate",
      "resolve_gs1",
      "verify_credential",
    ],
  );
  for (const tool of TOOLS) {
    assert.ok(tool.description.length > 50, `${tool.name} has a real description`);
    assert.equal(tool.inputSchema.type, "object");
    // Every tool must demand at least one argument, so none can be invoked
    // with an empty object. `get_passport_proof` takes EITHER an item
    // identifier OR a reference GTIN, which `required` cannot express, so it
    // carries the rule in `anyOf` instead. Both forms count.
    const schema = tool.inputSchema as {
      required: readonly string[];
      anyOf?: readonly { required: readonly string[] }[];
    };
    const demandsSomething =
      schema.required.length >= 1 ||
      Boolean(schema.anyOf?.length && schema.anyOf.every((b) => b.required.length >= 1));
    assert.ok(demandsSomething, `${tool.name} must require at least one argument`);
  }
});

test("unknown tool name rejects", async () => {
  await assert.rejects(
    () => callTool(client({}), "does_not_exist", {}),
    /Unknown tool: does_not_exist/,
  );
});

test("missing required argument returns a clean tool error", async () => {
  const result = await callTool(client({}), "verify_product", {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /'identifier' must be a non-empty string/);
});

// ---------------------------------------------------------------------------
// verify_product
// ---------------------------------------------------------------------------

test("verify_product: registered product with active certificate", async () => {
  const api = client({
    [`/resolve/${UID_HASH}`]: { body: RESOLVE_BODY },
    [`/certificate/${UID_HASH}`]: { body: CERTIFICATE_BODY },
  });
  const data = parse(await callTool(api, "verify_product", { identifier: UID_HASH }));
  assert.equal(data.status, "registered");
  assert.match(String(data.message), /^Registered number/);
  const product = data.product as Record<string, unknown>;
  assert.equal(product.product_name, "Atelier Bag No. 7");
  assert.equal(product.brand_name, "Maison Demo");
  assert.equal(product.token_id, "123");
  assert.equal(product.mint_tx_hash, RESOLVE_BODY.tx_hash);
  const certificate = data.certificate as Record<string, unknown>;
  assert.equal(certificate.certificate_number, "CERT-2026-0042");
  assert.equal(data.has_published_passport, true);
  assert.equal(data.anchored_on_base, true);
});

test("verify_product: an anchored passport is not denied because its batch was not", async () => {
  // The defect: `merkle_anchor` anchors a batch of PRODUCTS, `passport_anchor`
  // anchors the passport CONTENT. In production the second very often exists
  // without the first (the hourly sweep anchors passports, mint batches are
  // anchored separately), and reading `merkle_anchor` alone answered "not
  // anchored on Base" for a passport whose Merkle root is public.
  const api = client({
    [`/resolve/${UID_HASH}`]: {
      body: {
        ...RESOLVE_BODY,
        merkle_anchor: null,
        passport_anchor: {
          tx_hash: "0x30dfdf40",
          basescan_url: "https://basescan.org/tx/0x30dfdf40",
          merkle_root: "0x89044e6f",
          anchored_at: "2026-08-05T13:11:49Z",
          passport_version: 1,
          data_hash_matches: true,
        },
      },
    },
    [`/certificate/${UID_HASH}`]: { body: CERTIFICATE_BODY },
  });
  const data = parse(await callTool(api, "verify_product", { identifier: UID_HASH }));
  assert.equal(data.anchored_on_base, true);
});

test("verify_product: no anchor of either kind reports not anchored", async () => {
  const api = client({
    [`/resolve/${UID_HASH}`]: {
      body: { ...RESOLVE_BODY, merkle_anchor: null, passport_anchor: null },
    },
    [`/certificate/${UID_HASH}`]: { body: CERTIFICATE_BODY },
  });
  const data = parse(await callTool(api, "verify_product", { identifier: UID_HASH }));
  assert.equal(data.anchored_on_base, false);
});

test("verify_product: revoked certificate is surfaced", async () => {
  const api = client({
    "/resolve/CERT-2026-0042": { body: { ...RESOLVE_BODY, certificate: null } },
    "/certificate/CERT-2026-0042": { body: REVOKED_CERTIFICATE_BODY },
  });
  const data = parse(
    await callTool(api, "verify_product", { identifier: "CERT-2026-0042" }),
  );
  assert.equal(data.status, "revoked");
  assert.match(String(data.message), /REVOKED/);
});

test("verify_product: product without certificate", async () => {
  const api = client({
    [`/resolve/${UID_HASH}`]: { body: { ...RESOLVE_BODY, certificate: null } },
    [`/certificate/${UID_HASH}`]: {
      status: 404,
      body: { detail: "No certificate found for this product" },
    },
  });
  const data = parse(await callTool(api, "verify_product", { identifier: UID_HASH }));
  assert.equal(data.status, "found_no_certificate");
});

test("verify_product: unknown identifier returns status unknown (not an error)", async () => {
  const api = client({ [`/resolve/${UID_HASH}`]: NOT_FOUND });
  const result = await callTool(api, "verify_product", { identifier: UID_HASH });
  assert.equal(result.isError, undefined);
  const data = parse(result);
  assert.equal(data.status, "unknown");
  assert.match(String(data.message), /no SealTrust record/);
});

test("verify_product: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "verify_product", {
    identifier: UID_HASH,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Network error/);
});

test("verify_product: certificate enrichment failure keeps the resolved answer", async () => {
  // /resolve succeeds with an active certificate, but the secondary
  // /certificate enrichment 5xxs: the verification must still succeed from
  // the resolved data.
  const api = client({
    [`/resolve/${UID_HASH}`]: { body: RESOLVE_BODY },
    [`/certificate/${UID_HASH}`]: { status: 503, body: { detail: "upstream down" } },
  });
  const result = await callTool(api, "verify_product", { identifier: UID_HASH });
  assert.equal(result.isError, undefined);
  const data = parse(result);
  assert.equal(data.status, "registered");
});

// ---------------------------------------------------------------------------
// get_passport
// ---------------------------------------------------------------------------

test("get_passport: returns the published passport", async () => {
  const api = client({ [`/passport/${UID_HASH}`]: { body: PASSPORT_BODY } });
  const data = parse(await callTool(api, "get_passport", { identifier: UID_HASH }));
  assert.equal(data.passport_version, 3);
  assert.equal(data.access_tier, "public");
  assert.equal(data.gs1_digital_link, PASSPORT_BODY.gs1_digital_link);
  assert.deepEqual(data.data, PASSPORT_BODY.data);
});

test("get_passport: jsonld format is passed through", async () => {
  let seenQuery: string | null = null;
  const api = new ApiClient({
    baseUrl: BASE,
    fetchFn: (async (input: string | URL | Request) => {
      seenQuery = new URL(String(input)).searchParams.get("format");
      return new Response(JSON.stringify(PASSPORT_JSONLD_BODY), {
        status: 200,
        headers: { "content-type": "application/ld+json" },
      });
    }) as typeof fetch,
  });
  const data = parse(
    await callTool(api, "get_passport", { identifier: UID_HASH, format: "jsonld" }),
  );
  assert.equal(seenQuery, "jsonld");
  assert.equal(data["@type"], "Product");
});

test("get_passport: rejects an invalid format", async () => {
  const result = await callTool(client({}), "get_passport", {
    identifier: UID_HASH,
    format: "xml",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /'format' must be 'json' or 'jsonld'/);
});

test("get_passport: no published passport → not_found result", async () => {
  const api = client({
    [`/passport/${UID_HASH}`]: {
      status: 404,
      body: { detail: "No published passport found for this product" },
    },
  });
  const data = parse(await callTool(api, "get_passport", { identifier: UID_HASH }));
  assert.equal(data.found, false);
  assert.equal(data.error, "not_found");
  assert.match(String(data.message), /No published passport/);
});

test("get_passport: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "get_passport", {
    identifier: UID_HASH,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Network error/);
});

// ---------------------------------------------------------------------------
// get_passport_proof
// ---------------------------------------------------------------------------

test("get_passport_proof: returns hash, anchor and vc status", async () => {
  const api = client({ [`/passport/${UID_HASH}/proof`]: { body: PROOF_BODY } });
  const data = parse(
    await callTool(api, "get_passport_proof", { identifier: UID_HASH }),
  );
  const anchor = data.anchor as Record<string, unknown>;
  assert.equal(anchor.chain_id, 8453);
  assert.equal(anchor.type, "merkle_batch");
  assert.match(String(anchor.basescan_url), /^https:\/\/basescan\.org\/tx\//);
  assert.equal((data.vc as Record<string, unknown>).issued, true);
  assert.equal((data.verifications as Record<string, unknown>).count, 4);
});

test("get_passport_proof: unknown product → not_found result", async () => {
  const api = client({ [`/passport/${UID_HASH}/proof`]: NOT_FOUND });
  const data = parse(
    await callTool(api, "get_passport_proof", { identifier: UID_HASH }),
  );
  assert.equal(data.found, false);
  assert.equal(data.error, "not_found");
});

test("get_passport_proof: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "get_passport_proof", {
    identifier: UID_HASH,
  });
  assert.equal(result.isError, true);
});

// ---------------------------------------------------------------------------
// get_certificate
// ---------------------------------------------------------------------------

test("get_certificate: returns the public certificate", async () => {
  const api = client({ "/certificate/CERT-2026-0042": { body: CERTIFICATE_BODY } });
  const data = parse(
    await callTool(api, "get_certificate", { identifier: "CERT-2026-0042" }),
  );
  assert.equal(data.certificate_number, "CERT-2026-0042");
  assert.equal(data.status, "active");
  assert.equal(data.brand_name, "Maison Demo");
  assert.deepEqual(data.custom_fields, { edition: "42/200" });
});

test("get_certificate: unknown identifier → not_found result", async () => {
  const api = client({ "/certificate/NOPE": NOT_FOUND });
  const data = parse(await callTool(api, "get_certificate", { identifier: "NOPE" }));
  assert.equal(data.found, false);
  assert.equal(data.error, "not_found");
});

test("get_certificate: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "get_certificate", {
    identifier: "CERT-2026-0042",
  });
  assert.equal(result.isError, true);
});

// ---------------------------------------------------------------------------
// resolve_gs1
// ---------------------------------------------------------------------------

test("resolve_gs1: the printed serial yields the passport, whatever the redirect", async () => {
  // THE real production redirect, as measured: a LIVE unit goes to its
  // product page. Only `?linkType=dpp` and a retired unit still go to
  // `/passport/...`.
  //
  // The old code read the identifier from the Location header, with a regex
  // looking for `/passport/(...)`. It no longer matched anything, so no
  // passport was requested, and the tool answered "resolved, no passport" for
  // a unit whose passport answers 200. An AI concluded that no passport was
  // published, which is false.
  const api = client({
    "/01/03614280000000/21/Y5T2VGGF2NP9": {
      status: 302,
      headers: { location: "https://sealtrust.io/fr/product/Y5T2VGGF2NP9" },
    },
    "/passport/Y5T2VGGF2NP9": { body: PASSPORT_BODY },
  });
  const data = parse(
    await callTool(api, "resolve_gs1", {
      gtin: "03614280000000",
      serial: "Y5T2VGGF2NP9",
    }),
  );
  assert.equal(data.resolved, true);
  assert.equal(data.identifier, "Y5T2VGGF2NP9");
  assert.equal((data.passport as Record<string, unknown>).passport_version, 3);
  // The redirect is still reported: where a scan lands is worth knowing. It
  // just stopped being the source of truth about the unit.
  assert.match(String(data.redirects_to), /\/product\//);
});

test("resolve_gs1: a redirect to the passport works too", async () => {
  // The other form, for a retired unit or a `?linkType=dpp`. The result must
  // be the same: the serial decides, whatever the target.
  const api = client({
    "/01/03614280000000/21/Y5T2VGGF2NP9": {
      status: 302,
      headers: { location: "https://sealtrust.io/passport/Y5T2VGGF2NP9" },
    },
    "/passport/Y5T2VGGF2NP9": { body: PASSPORT_BODY },
  });
  const data = parse(
    await callTool(api, "resolve_gs1", {
      gtin: "03614280000000",
      serial: "Y5T2VGGF2NP9",
    }),
  );
  assert.equal(data.identifier, "Y5T2VGGF2NP9");
  assert.equal((data.passport as Record<string, unknown>).passport_version, 3);
});

test("resolve_gs1: without a published passport, the resolution still succeeds", async () => {
  const api = client({
    "/01/03614280000000/21/Y5T2VGGF2NP9": {
      status: 302,
      headers: { location: "https://sealtrust.io/fr/product/Y5T2VGGF2NP9" },
    },
    "/passport/Y5T2VGGF2NP9": {
      status: 404,
      body: { detail: "No published passport found for this product" },
    },
  });
  const data = parse(
    await callTool(api, "resolve_gs1", {
      gtin: "03614280000000",
      serial: "Y5T2VGGF2NP9",
    }),
  );
  assert.equal(data.resolved, true);
  assert.equal(data.identifier, "Y5T2VGGF2NP9");
  assert.equal(data.passport, null);
});

test("resolve_gs1: unknown link → not_found result", async () => {
  const api = client({
    "/01/03614280000000/21/ZZZZZZZZZZZZ": {
      status: 404,
      body: { detail: "No product found for this GS1 Digital Link" },
    },
  });
  const data = parse(
    await callTool(api, "resolve_gs1", { gtin: "03614280000000", serial: "ZZZZZZZZZZZZ" }),
  );
  assert.equal(data.found, false);
  assert.match(String(data.message), /No product found for this GS1 Digital Link/);
});

test("resolve_gs1: an API 400 (bad check digit) is a tool error the agent can fix", async () => {
  // A malformed GTIN no longer reaches the API (test/hardening.test.ts);
  // one with the right length but a wrong check digit still does.
  const api = client({
    "/01/03614280000001/21/Y5T2VGGF2NP9": {
      status: 400,
      body: { detail: "Invalid GTIN: the check digit does not match." },
    },
  });
  const result = await callTool(api, "resolve_gs1", {
    gtin: "03614280000001",
    serial: "Y5T2VGGF2NP9",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid GTIN/);
});

test("resolve_gs1: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "resolve_gs1", {
    gtin: "03614280000000",
    serial: "Y5T2VGGF2NP9",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Network error/);
});

// ---------------------------------------------------------------------------
// verify_credential
// ---------------------------------------------------------------------------

test("verify_credential: verified SD-JWT-VC", async () => {
  const api = client({ [`/passport/${UID_HASH}/vc/verify`]: { body: VC_VERIFY_BODY } });
  const data = parse(
    await callTool(api, "verify_credential", { identifier: UID_HASH }),
  );
  assert.equal(data.verified, true);
  assert.equal(data.issuer, "did:web:maison-demo.example");
  assert.equal(data.key_version, 1);
  assert.deepEqual(data.credential_subject, { productName: "Atelier Bag No. 7" });
});

test("verify_credential: no VC issued → not_found result", async () => {
  const api = client({
    [`/passport/${UID_HASH}/vc/verify`]: {
      status: 404,
      body: { detail: "No VC issued for this passport yet" },
    },
  });
  const data = parse(
    await callTool(api, "verify_credential", { identifier: UID_HASH }),
  );
  assert.equal(data.found, false);
  assert.match(String(data.message), /No VC issued/);
});

test("verify_credential: network failure is a tool error", async () => {
  const result = await callTool(offlineClient(), "verify_credential", {
    identifier: UID_HASH,
  });
  assert.equal(result.isError, true);
});

// A model or lot passport has no unit, so its credential is reached
// by its GTIN (and lot). A brand on the Compliance offer mints no unit at all:
// without these, none of its credentials could be checked.
test("verify_credential: a gtin verifies the MODEL passport's credential", async () => {
  const api = client({
    "/passport/01/02000000000121/vc/verify": {
      body: { ...VC_VERIFY_BODY, level: "model", gtin: "02000000000121" },
    },
  });
  const data = parse(await callTool(api, "verify_credential", { gtin: "02000000000121" }));
  assert.equal(data.verified, true);
  assert.equal(data.level, "model");
});

test("verify_credential: a gtin and a lot verify the LOT passport's credential", async () => {
  // This test used "LOT/26A", sent as "LOT%2F26A". The mock matched the
  // encoded path, the real API never did: its server decodes "%2F" to "/"
  // before routing, and it refuses "/" in a lot. A "/" in a lot is now
  // refused before any request, see test/hardening.test.ts.
  const api = client({
    "/passport/01/02000000000121/10/LOT-26A/vc/verify": {
      body: { ...VC_VERIFY_BODY, level: "batch", batch_code: "LOT-26A" },
    },
  });
  const data = parse(
    await callTool(api, "verify_credential", { gtin: "02000000000121", lot: "LOT-26A" }),
  );
  assert.equal(data.level, "batch");
  assert.equal(data.batch_code, "LOT-26A");
});

test("verify_credential: a lot without its gtin is refused", async () => {
  const result = await callTool(client({}), "verify_credential", { lot: "LOT-26A" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /gtin/);
});

test("verify_credential: an identifier and a gtin together are refused", async () => {
  const result = await callTool(client({}), "verify_credential", {
    identifier: UID_HASH,
    gtin: "02000000000121",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /exactly one/i);
});

test("verify_credential: neither an identifier nor a gtin is refused", async () => {
  const result = await callTool(client({}), "verify_credential", {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /exactly one/i);
});

// ---------------------------------------------------------------------------
// ApiClient behaviour
// ---------------------------------------------------------------------------

test("api client: 5xx responses become explicit tool errors", async () => {
  const api = client({
    [`/certificate/${UID_HASH}`]: { status: 503, body: { detail: "upstream down" } },
  });
  const result = await callTool(api, "get_certificate", { identifier: UID_HASH });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /SealTrust API error \(503\): upstream down/);
});

test("api client: malformed JSON body is a classified error, not a raw SyntaxError", async () => {
  const api = new ApiClient({
    baseUrl: BASE,
    fetchFn: (async () =>
      new Response("{ not valid json", {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  const result = await callTool(api, "get_certificate", { identifier: UID_HASH });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /invalid JSON response/);
});

test("api client: timeout surfaces as a network error, not a hang", async () => {
  const api = new ApiClient({
    baseUrl: BASE,
    timeoutMs: 50,
    fetchFn: ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      })) as typeof fetch,
  });
  const result = await callTool(api, "get_certificate", { identifier: UID_HASH });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out after 50ms/);
});

// ---------------------------------------------------------------------------
// Reference level: a GS1 link without AI 21 names a class, not an item
// ---------------------------------------------------------------------------

test("resolve_gs1: without a serial it resolves the REFERENCE passport", async () => {
  const api = client({
    "/01/03614280000000": {
      status: 302,
      headers: { location: "/fr/passport/01/03614280000000" },
    },
    "/passport/01/03614280000000": {
      status: 200,
      body: { ...PASSPORT_BODY, level: "model" },
    },
  });
  const data = parse(await callTool(api, "resolve_gs1", { gtin: "03614280000000" }));
  assert.equal(data.resolved, true);
  assert.equal(data.level, "model");
  // The redirect ends in /passport/01/{gtin}; capturing "01" as a unit
  // identifier would report a product that does not exist.
  assert.equal(data.identifier, null);
  assert.equal((data.passport as Record<string, unknown>).level, "model");
});

test("resolve_gs1: a blank serial reads as absent, not as an empty item", async () => {
  const api = client({
    "/01/03614280000000": {
      status: 302,
      headers: { location: "/fr/passport/01/03614280000000" },
    },
    "/passport/01/03614280000000": { status: 200, body: PASSPORT_BODY },
  });
  const data = parse(
    await callTool(api, "resolve_gs1", { gtin: "03614280000000", serial: "   " }),
  );
  assert.equal(data.level, "model");
});

test("get_passport_proof: a gtin returns the reference proof", async () => {
  const api = client({
    "/passport/01/03614280000000/proof": {
      status: 200,
      body: { ...PROOF_BODY, level: "model" },
    },
  });
  const data = parse(await callTool(api, "get_passport_proof", { gtin: "03614280000000" }));
  assert.equal(data.level, "model");
});

test("get_passport_proof: neither argument is refused with a usable message", async () => {
  const result = await callTool(client({}), "get_passport_proof", {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /exactly one/i);
});

test("get_passport_proof: both arguments are refused too", async () => {
  const result = await callTool(client({}), "get_passport_proof", {
    identifier: UID_HASH,
    gtin: "03614280000000",
  });
  assert.equal(result.isError, true);
});


// ── The serial printed on the label ──────────────────────────────────────────
//
// It is the ONLY identifier a person can read off a product: the QR encodes
// `/p/{serial}` and nothing else. The tool descriptions did not mention it, so
// an assistant handed a label code had no reason to pass it as is. A
// capability the model cannot read about is a capability nobody uses.

const SERIAL = "Y5T2VGGF2NP9";

test("the printed serial is sent to the API as is, with no conversion", async () => {
  // `verify_product` calls /resolve THEN /certificate: both are collected,
  // otherwise only the last call would be asserted on.
  const seen: string[] = [];
  const api = new ApiClient({
    baseUrl: BASE,
    fetchFn: (async (url: string | URL) => {
      seen.push(String(url));
      return new Response(JSON.stringify(RESOLVE_BODY), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  await callTool(api, "verify_product", { identifier: SERIAL });
  assert.ok(
    seen.some((u) => u.endsWith(`/resolve/${SERIAL}`)),
    `the serial should have been sent as is, calls seen: ${seen.join(", ")}`,
  );
});

test("the descriptions name the printed serial, and first", () => {
  const concerned = ["verify_product", "get_passport", "get_certificate"];
  for (const name of concerned) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool, `tool ${name} not found`);
    const desc = (tool.inputSchema.properties as Record<string, { description: string }>)
      .identifier.description;
    assert.match(desc, /serial/i, `${name} does not mention the printed serial`);
    assert.ok(
      desc.toLowerCase().indexOf("serial") < desc.toLowerCase().indexOf("uid_hash"),
      `${name} must name the printed serial before the uid_hash`,
    );
  }
});

test("the announced version is the package's", async () => {
  // It goes into the MCP handshake and the User-Agent header: a frozen
  // version makes the logs lie about what is running on the other side.
  // The path starts from the SOURCE folder: `.test-build/` holds no
  // package.json, and a test reading next to itself would pass for the
  // wrong reason.
  const { VERSION } = await import("../src/version.js");
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(VERSION, pkg.version);
});

// ── The product history ──────────────────────────────────────────────────────
//
// "How many owners?", "where has it been?", "when was it last checked?": the
// questions people actually ask about a second-hand item. The API always
// answered them, and no tool exposed it.

test("get_product_history: reads the product timeline", async () => {
  const api = client({
    [`/timeline/${UID_HASH}`]: {
      status: 200,
      body: { token_id: "42", timeline: [{ type: "transfer" }, { type: "verify" }] },
    },
  });
  const data = parse(await callTool(api, "get_product_history", { identifier: UID_HASH }));
  assert.equal((data.timeline as unknown[]).length, 2);
});

test("get_product_history: accepts the printed serial", async () => {
  const api = client({
    [`/timeline/${SERIAL}`]: { status: 200, body: { token_id: "42", timeline: [] } },
  });
  const result = await callTool(api, "get_product_history", { identifier: SERIAL });
  assert.notEqual(result.isError, true);
});

test("get_product_history: an unknown product answers like the other tools", async () => {
  // Same shape as get_certificate: a readable result the assistant can turn
  // into "no history for this code".
  const api = client({ [`/timeline/${UID_HASH}`]: { status: 404, body: { detail: "no" } } });
  const data = parse(await callTool(api, "get_product_history", { identifier: UID_HASH }));
  assert.equal(data.found, false);
  assert.equal(data.error, "not_found");
});

test("every declared tool has an implementation", async () => {
  // The guard that matters: a tool announced but not wired is worse than a
  // missing one, the assistant calls it and gets "unknown tool".
  for (const tool of TOOLS) {
    const result = await callTool(client({}), tool.name, {});
    const text = result.content[0].text;
    assert.ok(
      !/unknown tool/i.test(text),
      `${tool.name} is declared but not implemented`,
    );
  }
});

// ---------------------------------------------------------------------------
// The version prefix
// ---------------------------------------------------------------------------

test("every request goes under /v1, never to the deprecated surface", async () => {
  // The unversioned copies of these routes answer too, and this server used
  // to call them. They carry `Deprecation: true` and `Sunset: 2026-09-01`:
  // the API itself announces it intends to stop serving them. Nothing enforces
  // that date today, but a published npm package cannot be migrated once
  // installed. The day anyone acts on that notice, every installation breaks
  // at once, and no deployment on our side can repair it.
  //
  // This test reads the REAL URL. The route tables of the other tests strip
  // the prefix to stay readable.
  seenPaths.length = 0;

  const api = client({
    [`/resolve/${UID_HASH}`]: { body: RESOLVE_BODY },
    [`/certificate/${UID_HASH}`]: { body: CERTIFICATE_BODY },
    [`/passport/${UID_HASH}`]: { body: PASSPORT_BODY },
    [`/passport/${UID_HASH}/proof`]: { body: PROOF_BODY },
    [`/timeline/${UID_HASH}`]: { body: { token_id: "42", timeline: [] } },
  });

  await callTool(api, "verify_product", { identifier: UID_HASH });
  await callTool(api, "get_passport", { identifier: UID_HASH });
  await callTool(api, "get_passport_proof", { identifier: UID_HASH });
  await callTool(api, "get_product_history", { identifier: UID_HASH });

  assert.ok(seenPaths.length > 0, "no request observed");
  for (const path of seenPaths) {
    assert.ok(
      path.startsWith("/v1/"),
      `${path} goes to the deprecated surface instead of /v1`,
    );
  }
});

test("get_product_history: a 400 'hash format' does not say the serial is refused", async () => {
  // An older API answers 400 "Invalid UID hash format (must be 0x + 64 hex
  // characters)" for a well-formed but unknown identifier. The message is
  // wrong twice: that is not the required format, and the format is not why
  // the lookup failed. Passed through, it teaches an AI that printed serials
  // are refused, the exact opposite of what every tool description says.
  const api = client({
    "/timeline/ZZZZZZZZZZZZ": {
      status: 400,
      body: { detail: "Invalid UID hash format (must be 0x + 64 hex characters)" },
    },
  });
  const data = parse(
    await callTool(api, "get_product_history", { identifier: "ZZZZZZZZZZZZ" }),
  );
  assert.equal(data.found, false);
  assert.equal(data.error, "not_found");
  assert.doesNotMatch(String(data.message), /must be 0x/);
});

test("a genuine 400 stays a tool error", async () => {
  // Only that one message is neutralised. An invalid GTIN must stay an error
  // the agent can correct.
  const api = client({
    "/timeline/42": { status: 400, body: { detail: "Invalid GTIN" } },
  });
  const result = await callTool(api, "get_product_history", { identifier: "42" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid GTIN/);
});

test("every tool declares itself read-only in its MCP annotations", () => {
  for (const tool of TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.idempotentHint, true, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
    assert.ok(tool.title.length > 0, tool.name);
    assert.equal(tool.annotations.title, tool.title, tool.name);
  }
});
