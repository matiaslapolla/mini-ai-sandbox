# Running mini-ai-sandbox on a Linux PC

[`DEPLOY.md`](./DEPLOY.md) is the runbook for one specific host (cachy). This
doc is the **generic** version: bring up the runtime on any Linux box — a spare
laptop, a NUC, a homeserver — and expose it either on your **local network** or
over **Tailscale** so an agent elsewhere can reach it.

It is still a **single-container, single-tenant** runtime. Read the security
model in [`README.md`](../README.md) and [`SECURITY.md`](../SECURITY.md) before
exposing it anywhere — `/exec` hands a real shell to whoever holds the token.

## Two ways to run it

| Path | When |
|---|---|
| **Docker Compose** (recommended) | The hardening (`read_only` rootfs, `cap_drop`, `no-new-privileges`, `pids_limit`, mem/cpu ceilings) only exists in `docker-compose.yml`. This is the real isolation boundary. |
| **Bare Node** | Quick local experiment, or a box where you can't run Docker. No container boundary — the runtime is only as isolated as the OS user you run it as. |

---

## Option A — Docker Compose

### 1. Prerequisites

- Docker Engine + the Compose plugin, with your user in the `docker` group
  (`sudo usermod -aG docker $USER`, then re-login).
- Outbound network for the image build (`apt` + `npm`).
- ~2 GB free for the image, plus whatever you want to give `/workspace`.

### 2. Get the code

```bash
git clone <repo-url> mini-ai-sandbox
cd mini-ai-sandbox
```

### 3. Configure

Set the auth token — without it the API is unauthenticated and the runtime logs
a loud warning at boot. **On a network-exposed box this is not optional.**

```bash
cp .env.example .env
echo "RUNTIME_TOKEN=$(openssl rand -base64 32)" >> .env
```

`docker-compose.yml` already sets `NODE_ENV`, `HOST`, `PORT`, and
`WORKSPACE_ROOT`; `.env` carries `RUNTIME_TOKEN` and any limit overrides. Review
the ceilings in `docker-compose.yml` (`mem_limit: 4g`, `cpus: 4`,
`pids_limit: 512`) against your hardware and tune down for a small box.

### 4. Build and run

```bash
docker compose build
docker compose up -d
docker compose logs -f          # watch it boot; Ctrl-C to detach
```

A clean boot logs `event bus ready`, `sqlite database ready`, the manager
plugins, and finally listens on `:8080`. The container runs as the non-root
`sandbox` user on a read-only rootfs — only the `/workspace` volume and the
`/tmp` tmpfs are writable.

### 5. Auto-start on boot

`restart: unless-stopped` in `docker-compose.yml` already brings the container
back after a reboot **once the Docker daemon is up** — no extra unit needed.
Just confirm the daemon itself is enabled:

```bash
sudo systemctl enable docker
```

If you'd rather have systemd own the Compose project explicitly (so
`systemctl status` reflects it), drop in `/etc/systemd/system/mini-ai-sandbox.service`:

```ini
[Unit]
Description=mini-ai-sandbox runtime
Requires=docker.service
After=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/home/youruser/mini-ai-sandbox
ExecStart=/usr/bin/docker compose up -d
ExecStop=/usr/bin/docker compose down
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mini-ai-sandbox
```

---

## Option B — Bare Node (no Docker)

You lose the container boundary — the runtime can only reach what its OS user
can. Run it as a **dedicated unprivileged user** with nothing sensitive in its
home directory.

### 1. Prerequisites

- **Node.js 24+.** `node:sqlite` is stable and unflagged on 24; on 22 it is
  experimental. Don't go below 24. (`package.json` says `>=22`, but the
  container — the reference runtime — pins 24.)
- `bash`, `python3`, `git`, `ripgrep`, `curl`, `jq`, `sqlite3` on `PATH` — the
  toolchain the Docker image installs, the toolchain an agent will expect.

### 2. Get the code and build

```bash
git clone <repo-url> mini-ai-sandbox
cd mini-ai-sandbox
npm ci
npm run build            # tsc → dist/
```

### 3. Configure

```bash
cp .env.example .env
echo "RUNTIME_TOKEN=$(openssl rand -base64 32)" >> .env
```

Edit `.env` so `WORKSPACE_ROOT` points somewhere the runtime's user can write —
e.g. `WORKSPACE_ROOT=/var/lib/mini-ai-sandbox/workspace`. Bind to loopback
unless you mean to expose it: `HOST=127.0.0.1`.

### 4. Run

```bash
npm start                # node --env-file-if-exists=.env dist/index.js
curl localhost:8080/health
```

### 5. Auto-start with systemd

`/etc/systemd/system/mini-ai-sandbox.service`:

```ini
[Unit]
Description=mini-ai-sandbox runtime (bare node)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sandbox
WorkingDirectory=/opt/mini-ai-sandbox
ExecStart=/usr/bin/node --env-file-if-exists=.env dist/index.js
Restart=on-failure
RestartSec=5
# Hardening — the bare-node equivalent of the container's cap_drop / read_only.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/mini-ai-sandbox

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mini-ai-sandbox
journalctl -u mini-ai-sandbox -f
```

---

## Exposing it

The container (and the bare-node default below) binds to `127.0.0.1:8080` — not
reachable off-box. Pick **one** of the following.

### Option 1 — Local network (LAN)

Make the runtime reachable to other machines on the same network.

**Docker Compose** — edit the `ports:` mapping in `docker-compose.yml`:

```yaml
ports:
  # was: "127.0.0.1:8080:8080"
  - "0.0.0.0:8080:8080"          # all interfaces
  # or pin to one LAN interface:
  # - "192.168.1.50:8080:8080"
```

Then `docker compose up -d` to re-create the container.

**Bare Node** — set `HOST=0.0.0.0` in `.env` (or a specific LAN IP) and restart.

Open the firewall if one is active:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp
```

> ⚠️ On the LAN the API has **no transport encryption** and anyone who can
> reach port 8080 can try the token. `RUNTIME_TOKEN` is mandatory here, and
> scope the firewall rule to your subnet — never `ufw allow 8080` wide open.
> Prefer Tailscale (below) if the box or the agent ever leaves the LAN.

### Option 2 — Tailscale (recommended)

Reach the runtime from anywhere on your tailnet, with WireGuard encryption and a
stable name — without opening any port on the LAN.

Install Tailscale and join the tailnet:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Keep the runtime bound to loopback (`127.0.0.1:8080`, the default — don't change
the `ports:` mapping), then put `tailscale serve` in front of it:

```bash
tailscale serve --bg 8080
tailscale serve status            # shows the https:// URL
```

The agent now reaches it at `https://<hostname>.<tailnet>.ts.net` — TLS
terminated by Tailscale, traffic encrypted end to end, nothing exposed on the
LAN. This is the URL you put in `SANDBOX_URL`.

Alternatively, **bind directly to the tailnet interface** instead of using
`tailscale serve` — set the `ports:` mapping (Docker) or `HOST` (bare node) to
the machine's `100.x.y.z` Tailscale IP. You then reach it at
`http://100.x.y.z:8080` (no TLS; the tailnet itself is encrypted).

> Do **not** use `tailscale funnel` — that publishes the runtime to the public
> internet. A shell-exec API should never be internet-facing.

---

## Verify

`scripts/smoke.sh` exercises every endpoint group (sessions, files,
upload/download, exec, processes, cron, events, mcp) and checks the toolchain
(`python3`, `git`, `rg`, `jq`) via `/exec`. Run it against whatever URL you
exposed:

```bash
RUNTIME_TOKEN="$(grep ^RUNTIME_TOKEN .env | cut -d= -f2-)" \
  bash scripts/smoke.sh http://localhost:8080
# or, over Tailscale:
RUNTIME_TOKEN="..." bash scripts/smoke.sh https://<hostname>.<tailnet>.ts.net
```

Expect `SMOKE PASSED`. For Docker, also confirm a restart behaves — orphaned
processes reported, cron schedules restored:

```bash
docker compose restart
docker compose logs --since 1m
```

## Connecting an agent

Once the runtime answers on `SANDBOX_URL` with `Authorization: Bearer
$RUNTIME_TOKEN`:

- [`INTEGRATION.md`](./INTEGRATION.md) — the MCP endpoint and the typed client
  SDK (the two general integration paths).
- [`MASTRA-WORKSPACE.md`](./MASTRA-WORKSPACE.md) — wiring the runtime into a
  Mastra agent's `Workspace` as a custom sandbox provider.

## Operations

| Task | Docker Compose | Bare Node |
|---|---|---|
| Logs | `docker compose logs -f` | `journalctl -u mini-ai-sandbox -f` |
| Restart | `docker compose restart` | `systemctl restart mini-ai-sandbox` |
| Update | `git pull && docker compose build && docker compose up -d` | `git pull && npm ci && npm run build && systemctl restart mini-ai-sandbox` |
| Stop | `docker compose down` | `systemctl stop mini-ai-sandbox` |
| Shell in | `docker compose exec sandbox bash` | n/a |

## Troubleshooting

- **`node:sqlite` throws on boot (bare node)** — you're on Node < 24. Upgrade.
- **`npm ci` fails** — `package-lock.json` out of sync; run `npm install`,
  commit the lockfile, retry.
- **Container exits immediately** — `docker compose logs` shows the throw;
  usually a bad `.env` value or a `WORKSPACE_ROOT` the `sandbox` user can't
  write.
- **Agent gets 401** — token mismatch. The agent's `Authorization: Bearer`
  value must equal `RUNTIME_TOKEN` exactly. Header-less `EventSource` clients
  on `/events/stream` pass it as `?token=` instead.
- **Reachable locally but not over Tailscale** — check `tailscale serve status`
  and that the runtime is actually listening (`ss -tlnp | grep 8080`).
