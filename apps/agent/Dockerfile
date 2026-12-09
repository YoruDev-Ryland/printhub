# syntax=docker/dockerfile:1

# The Printhub agent as a container, for a Docker host on the printers' LAN. Build from the repository root:
#   docker build -f apps/agent/Dockerfile -t printhub-agent .

# ---- build: bundle the agent into one file and fetch the pinned, checksum-verified go2rtc and ffmpeg ----
FROM node:24-bookworm-slim AS build
# xz: the pinned ffmpeg comes as .tar.xz.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json .nvmrc ./
COPY packages/shared/package.json packages/shared/
COPY packages/drivers/package.json packages/drivers/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/agent/package.json apps/agent/
# Scripts are not needed: the bundle holds no native modules.
RUN npm ci --ignore-scripts
COPY packages packages
COPY apps/agent apps/agent
RUN mkdir /out \
    && node apps/agent/build/bundle.mjs \
    && cp apps/agent/dist/bundle/main.cjs /out/printhub-agent.cjs \
    && node --input-type=module -e "import { fetchVendored } from './apps/agent/build/fetch-go2rtc.mjs'; import { writeFileSync } from 'node:fs'; for (const [name, buf] of Object.entries(await fetchVendored())) writeFileSync('/out/' + name, buf, { mode: name.endsWith('.txt') ? 0o644 : 0o755 });" \
    && node apps/agent/build/fetch-ffmpeg.mjs --out /out \
    && test -x /out/go2rtc && test -x /out/ffmpeg

# ---- runtime ----
FROM node:24-bookworm-slim AS runtime
# The hub address and the key come from PRINTHUB_HUB_URL and PRINTHUB_AGENT_KEY. Nothing here needs to be kept:
# the folder below holds only the status file and print files on their way to a printer.
ENV NODE_ENV=production \
    PRINTHUB_AGENT_CONTAINER=1 \
    PRINTHUB_AGENT_CONFIG=/var/lib/printhub-agent/agent.json \
    PRINTHUB_AGENT_GO2RTC=/opt/printhub-agent/go2rtc
RUN groupadd --gid 10001 printhub \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin printhub \
    && mkdir -p /var/lib/printhub-agent && chown printhub:printhub /var/lib/printhub-agent
COPY --from=build /out /opt/printhub-agent
COPY LICENSE /opt/printhub-agent/LICENSE
WORKDIR /var/lib/printhub-agent
USER printhub
# Healthy while connected to the hub.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "process.exit(JSON.parse(require('fs').readFileSync('/var/lib/printhub-agent/status.json','utf8')).connected?0:1)"]
ENTRYPOINT ["node", "/opt/printhub-agent/printhub-agent.cjs"]
CMD ["run"]
