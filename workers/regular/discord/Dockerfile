FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY tsconfig.regular-worker.json ./
COPY lib/daechion ./lib/daechion
COPY lib/regular ./lib/regular
COPY lib/purchase-process.ts ./lib/purchase-process.ts
RUN ./node_modules/.bin/tsc -p tsconfig.regular-worker.json \
    && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.regular-build ./.regular-build
COPY scripts/regular-discord.cjs scripts/regular-discord-setup.cjs scripts/regular-operon-draft.cjs ./scripts/
COPY db/regular ./db/regular
COPY db/regular-ops/alert-candidates.sql ./db/regular-ops/
USER node
# Default to a single read-only Discord check, even without a database.
CMD ["node", "scripts/regular-discord.cjs", "inspect"]
