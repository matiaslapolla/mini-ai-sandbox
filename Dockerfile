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
# Phase 6 extends this stage with the sandbox toolchain (bash, python3, git,
# ripgrep, jq, sqlite3, cron) and the Playwright/Chromium system dependencies.
# Phase 0 only needs to run the Node server itself.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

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
