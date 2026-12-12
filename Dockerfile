# The public, read-only MCP server served at https://mcp.sealtrust.io/mcp.
#
# The same package as `npx @sealtrust-io/mcp-server`, started with `--http`:
# one tool registry, served over Streamable HTTP instead of stdio.
#
# The base image is pinned by digest.

# ── Build: TypeScript -> dist/ ──
FROM node:22-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS builder
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── Runtime ──
FROM node:22-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d
WORKDIR /srv
ENV NODE_ENV=production
# A published base image freezes its Debian packages on its publication day;
# the image scan counts the fixes released since as fixable findings, so they
# are applied at build time. npm is not needed to run either.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=builder --chown=root:root /srv/package.json ./
COPY --from=builder --chown=root:root /srv/node_modules ./node_modules
COPY --from=builder --chown=root:root /srv/dist ./dist
# Files owned by root, process run as `node` (uid 1000): the process cannot
# rewrite its own code, and the container runs with a read-only root anyway.
USER node
ENV MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js", "--http"]
