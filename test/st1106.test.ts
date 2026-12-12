// ST-1106. The MCP server never says "authentic" without a chip proving it.
//
// verify_product answered status "authentic" and « Authentic product: an
// active SealTrust certificate of authenticity is on record. » An active
// certificate proves that the brand registered this number. It does not
// prove that the object in hand is the original: a QR code or a serial can be
// copied. The public pages say « Numéro enregistré » (ST-1040, ST-1084), the
// API says "Registered number" (ST-1105); an AI agent must say the same.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ApiClient } from "../src/api.js";
import { callTool, TOOLS } from "../src/tools.js";
import { CERTIFICATE_BODY, RESOLVE_BODY, UID_HASH } from "./fixtures.js";

const BASE = "https://api.test.local";
const HERE = dirname(fileURLToPath(import.meta.url));

/** A claim that the item IS the original. "Authentication scans" (chip
 *  reads, which do prove it) and the document's name, "certificate of
 *  authenticity", are not claims about the item in hand. */
function claims(text: string): boolean {
  return /\bauthentic\b|\bgenuine\b/i.test(text);
}

function client(): ApiClient {
  const fetchImpl = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
    const body =
      path === `/resolve/${UID_HASH}` ? RESOLVE_BODY : path === `/certificate/${UID_HASH}` ? CERTIFICATE_BODY : null;
    return new Response(JSON.stringify(body ?? { detail: "Not found" }), {
      status: body ? 200 : 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return new ApiClient({ baseUrl: BASE, fetchFn: fetchImpl });
}

test("the detector sees the measured sentence and spares the document's name", () => {
  assert.equal(claims("Authentic product: an active SealTrust certificate of authenticity is on record."), true);
  assert.equal(claims("Fetch the public certificate of authenticity for a product"), false);
  assert.equal(claims("ownership movements and authentication scans"), false);
  assert.equal(claims("a genuine SealTrust-registered item"), true);
});

test("an active certificate reads as a registered number, never as authentic", async () => {
  const result = await callTool(client(), "verify_product", { identifier: UID_HASH });
  const data = (JSON.parse(result.content[0].text) as { result: Record<string, unknown> }).result;
  assert.equal(data.status, "registered");
  assert.match(String(data.message), /^Registered number/);
  assert.equal(claims(String(data.message)), false);
});

test("no tool description claims authenticity", () => {
  const guilty = TOOLS.filter((t) => claims(t.description)).map((t) => t.name);
  assert.deepEqual(guilty, []);
});

test("neither the server's instructions nor any message of the source claims it", () => {
  for (const file of ["server.ts", "tools.ts"]) {
    const source = readFileSync(join(HERE, "..", "..", "src", file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    const strings = [...source.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const guilty = strings.filter(claims);
    assert.deepEqual(guilty, [], `${file} claims authenticity: ${guilty.join(" | ")}`);
  }
});
