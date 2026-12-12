// Kept in sync with package.json: the bin must not read files at runtime.
// This value is announced to the MCP client at the handshake and travels in
// the User-Agent header of every call, so it must equal the `version` field of
// package.json. A test checks that the two agree.
export const VERSION = "0.7.2";
