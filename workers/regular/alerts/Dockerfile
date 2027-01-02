FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.regular-worker.json ./
COPY lib/daechion ./lib/daechion
COPY lib/regular ./lib/regular
COPY lib/purchase-process.ts ./lib/purchase-process.ts
RUN ./node_modules/.bin/tsc -p tsconfig.regular-worker.json && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.regular-build ./.regular-build
COPY scripts/regular-alerts.cjs ./scripts/
USER node
CMD ["node","scripts/regular-alerts.cjs","check"]
