# Deploying to cachy

Phase 6 runbook. The runtime ships as a single Docker container — one image,
many path-isolated session workspaces. Everything (including `npm ci` and the
TypeScript build) runs **inside the container**, so the host's Node version is
irrelevant.

## Prerequisites (cachy)

- Docker + Docker Compose, with your user in the `docker` group.
- Outbound network for the image build (`apt` + `npm`).
- ~2 GB free for the image; whatever you want to give `/workspace` for session
  data.

## 1. Get the code onto cachy

```bash
ssh cachy
git clone <repo-url> mini-ai-sandbox    # or rsync the working tree
cd mini-ai-sandbox
```

If you `rsync` instead of cloning, exclude `node_modules/`, `dist/`,
`.dev-workspace/`, `workspace/` — `.dockerignore` already keeps them out of the
build context, but no need to copy them at all.

## 2. Configure

The only setting that matters before first boot is the auth token. **Set it** —
without it the API is unauthenticated and the runtime logs a loud warning.

```bash
cp .env.example .env
echo "RUNTIME_TOKEN=$(openssl rand -base64 32)" >> .env
```

`docker-compose.yml` already sets `NODE_ENV`, `HOST`, `PORT`, and
`WORKSPACE_ROOT`; `.env` is for `RUNTIME_TOKEN` and any limit overrides. Review
the resource ceilings in `docker-compose.yml` against the host — the defaults
(`mem_limit: 4g`, `cpus: 4`, `pids_limit: 512`) are a conservative slice of
cachy's 12 cores / 31 GiB and are a sane ceiling for a single sandbox.

## 3. Build and run

```bash
docker compose build
docker compose up -d
docker compose logs -f          # watch it boot; Ctrl-C to detach
```

A clean boot logs `event bus ready`, `sqlite database ready`, the manager
plugins, and finally listens on `:8080`. The container runs as the non-root
`sandbox` user on a read-only rootfs — only the `/workspace` volume and the
`/tmp` tmpfs are writable.

## 4. Smoke-test

`scripts/smoke.sh` exercises every endpoint group (sessions, files,
upload/download, exec, processes, cron, events, mcp) and checks the container
toolchain (`python3`, `git`, `rg`, `jq`) via `/exec`:

```bash
RUNTIME_TOKEN="$(grep ^RUNTIME_TOKEN .env | cut -d= -f2-)" \
  bash scripts/smoke.sh http://localhost:8080
```

Expect `SMOKE PASSED` at the end. Then confirm a restart behaves:

```bash
docker compose restart
docker compose logs --since 1m   # ProcessManager reports orphaned processes;
                                 # CronManager logs `restored` schedules
```

## 5. Expose over Tailscale

The container binds to `127.0.0.1:8080` by default — not reachable off-box.
Pick one:

- **`tailscale serve`** (simplest): `tailscale serve --bg 8080`, then reach it
  at `https://cachy.<tailnet>.ts.net`. TLS is handled for you.
- **Bind to the tailnet interface**: change the `ports:` mapping in
  `docker-compose.yml` from `127.0.0.1:8080:8080` to `<tailscale-ip>:8080:8080`.

Either way the agent connects with `Authorization: Bearer <RUNTIME_TOKEN>` (or
`?token=` for header-less `EventSource` clients on `/events/stream`). See
[`INTEGRATION.md`](./INTEGRATION.md) for the Mastra/MCP wiring.

## 6. Operations

| Task | Command |
|---|---|
| Logs | `docker compose logs -f` |
| Restart | `docker compose restart` |
| Update | `git pull && docker compose build && docker compose up -d` |
| Stop | `docker compose down` (the `./workspace` volume persists) |
| Shell in | `docker compose exec sandbox bash` |

## Flagged risks — status

- **`fs.watch` over the bind mount** — *not a concern.* `WorkspaceManager`
  emits `file_*` events **synchronously** from its own write paths; the runtime
  does not use `fs.watch` at all. (An `fs.watch` layer to also catch files a
  shell creates directly is noted in [`FUTURE.md`](../FUTURE.md).)
- **Playwright / Chromium in the container** — N/A until Phase 4. Browser
  automation runs last; the Chromium system deps and the `shm_size: 1gb` in
  `docker-compose.yml` are staged for it but unused today.

## If the build or boot fails

- `npm ci` fails → `package-lock.json` is out of sync; run `npm install`
  locally, commit the lockfile, rebuild.
- `node:sqlite` errors → the image pins `node:24-bookworm-slim`, where
  `node:sqlite` is available unflagged. Don't downgrade the base image.
- Container exits immediately → `docker compose logs` shows the throw; most
  often a bad `.env` value or a `WORKSPACE_ROOT` the `sandbox` user can't write
  (it shouldn't be — `/workspace` is the mounted volume, owned by `sandbox`).
