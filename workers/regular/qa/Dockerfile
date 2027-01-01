# The application root stays unchanged. Use only on the private QA service.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --include=dev --no-audit --no-fund
COPY tsconfig.regular-worker.json ./
COPY workers/regular/qa/tsconfig.json ./workers/regular/qa/
COPY lib/daechion ./lib/daechion
COPY lib/regular ./lib/regular
COPY lib/purchase-process.ts ./lib/
COPY tests/regular-fixture.ts tests/regular-card-reader.test.ts ./tests/
RUN ./node_modules/.bin/tsc -p workers/regular/qa/tsconfig.json && node --test .regular-build/tests/regular-card-reader.test.js

# Keep the package versions locked without shipping Next, Chromium or the web app.
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
COPY package.json package-lock.json ./
RUN node -e "const {pg,zod}=require('./package.json').dependencies;require('node:fs').writeFileSync('package.json',JSON.stringify({private:true,dependencies:{pg,zod}}))" \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM postgres:17-bookworm
WORKDIR /app
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime /app/node_modules ./node_modules
COPY --from=build /app/.regular-build ./.regular-build
COPY db/regular/ ./db/regular/
COPY scripts/regular-followup.cjs ./scripts/
COPY workers/regular/qa/launch.sh workers/regular/qa/verify.cjs workers/regular/qa/cards-fixture.cjs workers/regular/qa/first-payment.cjs ./workers/regular/qa/
COPY tests/regular-journey.test.mjs tests/regular-paid-journey.test.mjs ./tests/
USER postgres
RUN node -e "require('./workers/regular/qa/verify.cjs');require('pg')" && sh -n ./workers/regular/qa/launch.sh
ENTRYPOINT ["/bin/sh","/app/workers/regular/qa/launch.sh"]
