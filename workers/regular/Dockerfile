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
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY workers/daechion/browser/package*.json ./workers/daechion/browser/
RUN cd workers/daechion/browser && npm ci --omit=dev --ignore-scripts && npx playwright install --with-deps chromium
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.regular-build ./.regular-build
COPY workers/daechion/browser/provider.cjs workers/daechion/browser/session-store.cjs workers/daechion/browser/token-state.cjs ./workers/daechion/browser/
COPY db/regular ./db/regular
COPY db/regular-ops/product-roles.sql db/regular-ops/alert-candidates.sql db/regular-ops/alert-roles.sql db/regular-ops/reliability-roles.sql db/regular-ops/safeguard-roles.sql ./db/regular-ops/
COPY db/regular-ops/billing-recovery-roles.sql db/regular-ops/welcome-recovery-roles.sql ./db/regular-ops/
COPY scripts/regular.cjs scripts/regular-billing.cjs scripts/regular-lms.cjs scripts/regular-discord.cjs scripts/regular-followup.cjs scripts/regular-roster-access.cjs scripts/regular-live.cjs ./scripts/
USER node
# The default command requires REGULAR27_DATABASE_NAME and never starts a loop.
CMD ["node", "scripts/regular-lms.cjs", "check"]
