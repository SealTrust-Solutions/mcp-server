#!/usr/bin/env node
// @sealtrust-io/mcp-server — MCP server over the SealTrust public API.
// Run with:  npx @sealtrust-io/mcp-server           (stdio, the default)
//            npx @sealtrust-io/mcp-server --http    (Streamable HTTP, /mcp)
//
// This file is both the package `bin` and its `main` library entrypoint, so it
// re-exports the public API below. The stdio server therefore only boots when
// the module is executed directly (as the CLI) — importing the package as a
// library must NOT start a server.

import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runHttp } from "./http.js";
import { runStdio } from "./server.js";

export { ApiClient, ApiError, NetworkError } from "./api.js";
export { callTool, TOOLS, UNTRUSTED_NOTICE } from "./tools.js";
export { createServer } from "./server.js";
export { createHttpServer } from "./http.js";

/**
 * True when this module is the process entry point — i.e. run as the CLI
 * (`node dist/index.js`, `npx @sealtrust-io/mcp-server`, or a global bin),
 * but NOT when imported as a library.
 *
 * npx and global installs execute the package through its `bin` symlink, so
 * `process.argv[1]` is the symlink path while `import.meta.url` resolves to the
 * real file. We therefore resolve symlinks on both sides before comparing, so
 * the stdio server boots under npx too (it previously did not, and the process
 * exited immediately with no MCP handshake).
 */
function isRunAsEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryReal = pathToFileURL(realpathSync(entry)).href;
    const selfReal = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
    return entryReal === selfReal;
  } catch {
    return false;
  }
}

if (isRunAsEntry()) {
  const run = process.argv.includes("--http") ? runHttp : runStdio;
  run().catch((err: unknown) => {
    console.error("[sealtrust-mcp-server] fatal:", err);
    process.exit(1);
  });
}
