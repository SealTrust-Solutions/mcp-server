// `server.json` is the entry of the official MCP registry. The
// registry checks that its `name` matches `mcpName` in the published npm
// package, so the two must never drift, and the version follows the package.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// From `.test-build/test/`, two levels up is the package root (see the version
// test in tools.test.ts for why the compiled folder is not read).
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

async function json(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(ROOT, name), "utf8")) as Record<string, unknown>;
}

test("server.json carries the package's registry name and version", async () => {
  const pkg = await json("package.json");
  const server = await json("server.json");
  assert.equal(server.name, "io.github.SealTrust-Solutions/mcp-server");
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  // The registry caps the description at 100 characters.
  assert.ok(String(server.description).length <= 100);
});

test("server.json announces the hosted server over streamable HTTP", async () => {
  const server = await json("server.json");
  assert.deepEqual(server.remotes, [
    { type: "streamable-http", url: "https://mcp.sealtrust.io/mcp" },
  ]);
});

test("server.json declares https icons served by sealtrust.io", async () => {
  const server = await json("server.json");
  const icons = server.icons as Array<{ src: string; mimeType: string }>;
  assert.ok(Array.isArray(icons) && icons.length > 0);
  for (const icon of icons) {
    assert.match(icon.src, /^https:\/\/sealtrust\.io\//);
    assert.match(icon.mimeType, /^image\//);
  }
});
