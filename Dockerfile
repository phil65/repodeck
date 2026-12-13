# Multi-stage Bun production image for RepoDeck (modeled on phil65.cloud conventions).
FROM oven/bun:1.4.5 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

FROM base AS prod-deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --production

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build

FROM base AS runtime
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV REPODECK_CACHE_DIR=/data/cache
ENV REPODECK_ROOT=/data/workspace

# git + ca-certificates for shallow workspace mirroring & local repo inspection.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Fixed UID/GID matching phil65.cloud services so volume ownership stays stable.
RUN groupadd --system --gid 10001 app \
  && useradd --system --uid 10001 --gid app --create-home --home-dir /home/app \
    --shell /usr/sbin/nologin app \
  && mkdir -p /data/cache /data/workspace \
  && chown -R app:app /data

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json tsconfig.json ./
COPY src/server ./src/server
COPY src/lib ./src/lib
COPY scripts/serve.ts scripts/mcp-stdio.ts ./scripts/

USER app
EXPOSE 3000
CMD ["bun", "scripts/serve.ts"]
