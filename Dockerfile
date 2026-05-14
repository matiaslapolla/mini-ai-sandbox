# syntax=docker/dockerfile:1

# ─── build stage ─────────────────────────────────────────────────────────────
# Node 24: node:sqlite is stable and unflagged here.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ─── runtime stage ───────────────────────────────────────────────────────────
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Sandbox toolchain — the commands an agent expects in a Linux workspace.
# `bash` because the runtime spawns every command via `bash -c`; the rest are
# common agent tools. Cron is provided by the runtime's own `/cron/*` API
# (croner, in-process) — no system cron daemon needed. The Playwright/Chromium
# system dependencies are added by Phase 4.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash python3 git ripgrep curl jq sqlite3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# Non-root runtime user. /workspace is the only path the runtime writes to and
# is expected to be a mounted volume.
RUN useradd --system --create-home --uid 10001 sandbox \
 && mkdir -p /workspace \
 && chown -R sandbox:sandbox /workspace
USER sandbox

EXPOSE 8080
CMD ["node", "dist/index.js"]
