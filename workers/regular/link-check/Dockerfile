# Build the existing student page and real registration logic without credentials.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.regular-tests.json next.config.mjs middleware.ts postcss.config.mjs tailwind.config.ts ./
COPY app ./app
COPY components ./components
COPY lib ./lib
COPY public/logo.png ./public/
COPY tests/regular-*.ts tests/regular-link-seed.test.mjs ./tests/
COPY db/regular ./db/regular
COPY workers/regular/link-check/seed.cjs ./workers/regular/link-check/
RUN ./node_modules/.bin/tsc -p tsconfig.regular-tests.json \
    && node --test tests/regular-link-seed.test.mjs \
    && ./node_modules/.bin/next build --turbopack \
    && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# Only a disposable socket-only cluster under /tmp. Do not attach a data volume.
FROM postgres:17-bookworm
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.regular-build ./.regular-build
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/db/regular ./db/regular
COPY package.json package-lock.json next.config.mjs ./
COPY scripts/regular-followup.cjs ./scripts/
COPY workers/regular/link-check/launch.sh workers/regular/link-check/*.cjs ./workers/regular/link-check/
RUN sed -i 's/\r$//' workers/regular/link-check/launch.sh
USER postgres
RUN sh -n workers/regular/link-check/launch.sh \
    && node --check workers/regular/link-check/server.cjs \
    && node --check workers/regular/link-check/operator.cjs \
    && node -e "require('next');require('pg');require('./workers/regular/link-check/server.cjs');require('./workers/regular/link-check/operator.cjs')"
ENTRYPOINT ["/bin/sh","/app/workers/regular/link-check/launch.sh"]
