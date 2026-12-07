# syntax=docker/dockerfile:1

# ---- build: compile shared and drivers (tsc to dist), server (tsc) and web (Vite) ----
FROM node:24-bookworm-slim AS build
# Toolchain only as a fallback for native modules without a prebuilt binary.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/drivers/package.json packages/drivers/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# The agent workspace is not part of the image, but npm ci needs every workspace's package.json to match the lockfile.
COPY apps/agent/package.json apps/agent/
RUN npm ci
COPY packages packages
COPY apps apps
# Workspace packages expose TS source under the `development` export condition and compiled dist as `default`.
# `npm run build` builds shared, drivers, server and web in dependency order.
RUN npm run build

# ---- deps: production-only node_modules (native modules built for this libc/arch) ----
FROM node:24-bookworm-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/drivers/package.json packages/drivers/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/agent/package.json apps/agent/
RUN npm ci --omit=dev -w @printhub/server -w @printhub/shared -w @printhub/drivers --include-workspace-root=false

# ---- runtime ----
FROM node:24-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PRINTHUB_DATA_DIR=/data \
    PRINTHUB_HOST=0.0.0.0 \
    PRINTHUB_PORT=8080 \
    PRINTHUB_WEB_DIR=/app/web
RUN groupadd --gid 10001 printhub \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin printhub \
    && mkdir /data && chown printhub:printhub /data
# The entrypoint starts as root only to give /data to PUID:PGID, then runs Printhub as that user.
COPY docker/entrypoint.sh /usr/local/bin/printhub-entrypoint
COPY docker/printhub-backup.sh /usr/local/bin/printhub-backup
RUN chmod 0755 /usr/local/bin/printhub-entrypoint /usr/local/bin/printhub-backup
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/package.json package.json
COPY --from=deps /app/packages/shared/package.json packages/shared/package.json
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=deps /app/packages/drivers/package.json packages/drivers/package.json
COPY --from=build /app/packages/drivers/dist packages/drivers/dist
COPY --from=deps /app/apps/server/package.json apps/server/package.json
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/server/drizzle apps/server/drizzle
COPY --from=build /app/apps/web/dist /app/web
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PRINTHUB_PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["printhub-entrypoint"]
CMD ["node", "apps/server/dist/main.js"]
