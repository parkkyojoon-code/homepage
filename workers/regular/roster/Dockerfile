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
COPY scripts/regular.cjs scripts/regular-roster-access.cjs scripts/regular-roster-setup.cjs ./scripts/
USER node
CMD ["node", "scripts/regular-roster-setup.cjs"]
