# Self-Hosting Qooqi (`@qooqi/cli`)

Run the headless Qooqi server (`@qooqi/cli`) on your own Linux server, VPS, or container host. This guide covers Docker, Docker Compose, the hardened Linux `systemd` installer, TLS/tunnel access, remote pairing management, backups, and upgrades.

For linking a headless Linux server to the Qooqi iPhone/iPad app over Qooqi's managed Cloudflare tunnel, also see [docs/vps.md](vps.md). For direct LAN/Tailnet browser flags, see [REMOTE.md](../REMOTE.md).

## Security Defaults

- **Loopback by default**: `qooqi` binds `127.0.0.1:3773` unless configured otherwise. Never expose an unauthenticated Qooqi server to `0.0.0.0`.
- **Fail-closed remote access policy**: The server refuses to start on a non-loopback address or with `QOOQI_PUBLIC_URL` unless `QOOQI_AUTH_TOKEN` is set. Plaintext non-loopback binds are also refused unless `QOOQI_PUBLIC_URL=https://...` is configured (or `QOOQI_ALLOW_INSECURE_REMOTE=true` is set explicitly on a trusted LAN).
- **Keep secrets out of argv**: Never pass `QOOQI_AUTH_TOKEN` or `CLOUDFLARE_TUNNEL_TOKEN` as CLI flags in production services or scripts (command-line arguments are visible via `ps` and shell history). Load them from a `0600` environment file or pass them via stdin (`--claim-token-stdin`).
- **Private state directory**: Qooqi stores SQLite state, attachments, and host secrets under `QOOQI_HOME` (`/data` in Docker, `/var/lib/qooqi` on VPS) with `0700` permissions.
- **Health endpoint**: `GET /health` is unauthenticated and returns only shape-level readiness diagnostics (no prompts, chat content, or secrets).

## Option 1: Docker

The official multi-arch image (`linux/amd64`, `linux/arm64`) is built from [Dockerfile](../Dockerfile) on `node:24-slim` with `tini`, `git`, `curl`, `ca-certificates`, and pinned multi-arch `cloudflared`, running as non-root user `qooqi` (`UID/GID 10001`).

### Pull or build the image

```sh
# Pull a tagged release from GitHub Container Registry
docker pull ghcr.io/smolboon/qooqi-server:v2.1.0

# Or build locally from the repository root
docker build -t qooqi-server:local .

# Optional: omit bundled cloudflared
docker build --build-arg INSTALL_CLOUDFLARED=false -t qooqi-server:local .
```

### Run headless with loopback-only access (local host)

```sh
QOOQI_AUTH_TOKEN="$(openssl rand -hex 32)"

docker run -d \
  --name qooqi \
  --restart unless-stopped \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -p 127.0.0.1:3773:3773 \
  -v qooqi-data:/data \
  -v qooqi-home:/home/qooqi \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  -e QOOQI_HOST=0.0.0.0 \
  -e QOOQI_AUTH_TOKEN \
  -e QOOQI_ALLOW_INSECURE_REMOTE=true \
  ghcr.io/smolboon/qooqi-server:v2.1.0
```

> Docker bridge port forwarding (`-p 127.0.0.1:3773:3773`) routes host loopback traffic to the container's bridge interface (`0.0.0.0:3773`), which is why `QOOQI_HOST=0.0.0.0` + `QOOQI_AUTH_TOKEN` is set inside the container while the host port remains bound strictly to `127.0.0.1`. When terminating TLS in front of Docker, set `QOOQI_PUBLIC_URL=https://qooqi.example.com` and omit `QOOQI_ALLOW_INSECURE_REMOTE`.

Verify container health:

```sh
curl --fail http://127.0.0.1:3773/health
docker exec qooqi qooqi server status --url http://127.0.0.1:3773
```

### Run headless with Qooqi Managed Remote (no published ports)

To reach the container from the Qooqi iPhone/iPad or desktop app with zero inbound ports:

```sh
docker run -d \
  --name qooqi \
  --restart unless-stopped \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -v qooqi-data:/data \
  -v qooqi-home:/home/qooqi \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  -e QOOQI_HOST=127.0.0.1 \
  -e QOOQI_REMOTE_CONNECTIONS=1 \
  -e QOOQI_CLOUDFLARED_PATH=/usr/local/bin/cloudflared \
  ghcr.io/smolboon/qooqi-server:v2.1.0

docker exec -it qooqi qooqi auth --device-code
docker exec -it qooqi qooqi remote code
```

## Option 2: Docker Compose

Use [deploy/docker/docker-compose.yml](../deploy/docker/docker-compose.yml) and [deploy/docker/.env.example](../deploy/docker/.env.example).

```sh
cd deploy/docker
cp .env.example .env
chmod 600 .env
```

Edit `.env`:

- Generate and set `QOOQI_AUTH_TOKEN` (`openssl rand -hex 32`).
- Pin `QOOQI_IMAGE` to a release tag (for example `ghcr.io/smolboon/qooqi-server:v2.1.0`).
- For HTTPS behind a reverse proxy or Cloudflare Tunnel, set `QOOQI_PUBLIC_URL=https://qooqi.example.com` and keep `QOOQI_ALLOW_INSECURE_REMOTE=false`.
- For direct host-loopback browser access (`http://127.0.0.1:3773`) without TLS, set `QOOQI_ALLOW_INSECURE_REMOTE=true`.

Start the service:

```sh
docker compose up -d
docker compose ps
```

### Optional Cloudflare Tunnel profile

Set `QOOQI_PUBLIC_URL=https://qooqi.example.com` and `CLOUDFLARE_TUNNEL_TOKEN` in `.env`, configure the Cloudflare Zero Trust tunnel route to point to `http://qooqi:3773`, and start with the `cloudflare` profile:

```sh
docker compose --profile cloudflare up -d
```

The `cloudflared` sidecar reads `TUNNEL_TOKEN` from its environment (never CLI arguments), waits for Qooqi's `/health` check to pass, and runs read-only with `no-new-privileges:true` and all Linux capabilities dropped.

## Option 3: Headless Linux VPS (`systemd`)

Use [scripts/install-vps.sh](../scripts/install-vps.sh) on a Linux x64 or arm64 host with **Node.js 24 (24.10+)** and `systemd`.

### Preview with `--dry-run` first

```sh
bash scripts/install-vps.sh --dry-run
```

### 1-line install (loopback-only default)

```sh
curl -fsSL https://raw.githubusercontent.com/smolboon/qooqi/main/scripts/install-vps.sh | sudo bash
```

### Install behind an HTTPS reverse proxy (token via stdin)

Never pass tokens as CLI flags. Pipe `QOOQI_AUTH_TOKEN` over stdin using `--claim-token-stdin`:

```sh
openssl rand -hex 32 | sudo bash scripts/install-vps.sh \
  --claim-token-stdin \
  --public-url https://qooqi.example.com
```

### Install for Qooqi Managed Remote (iPhone/iPad pairing)

```sh
sudo bash scripts/install-vps.sh --remote-connections
sudo -u qooqi env HOME=/var/lib/qooqi QOOQI_HOME=/var/lib/qooqi qooqi auth --device-code
sudo -u qooqi env HOME=/var/lib/qooqi QOOQI_HOME=/var/lib/qooqi qooqi remote code
```

### What `install-vps.sh` configures

| Component           | Default                             | Hardening                                                                                                                                                               |
| ------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| System user & group | `qooqi:qooqi`                       | Dedicated unprivileged system account (`nologin` shell)                                                                                                                 |
| State directory     | `/var/lib/qooqi`                    | Mode `0700`, owned by `qooqi:qooqi`                                                                                                                                     |
| Environment file    | `/etc/qooqi/env`                    | Mode `0600`, owned by `root:root` (read by `systemd` before privilege drop)                                                                                             |
| Unit file           | `/etc/systemd/system/qooqi.service` | `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `ReadWritePaths=/var/lib/qooqi`, `Restart=on-failure`, `RestartSec=5`, `UMask=0077` |

### Status and uninstall

```sh
sudo bash scripts/install-vps.sh --status
sudo bash scripts/install-vps.sh --uninstall            # keeps /var/lib/qooqi and /etc/qooqi/env
sudo bash scripts/install-vps.sh --uninstall --purge    # also deletes /var/lib/qooqi and /etc/qooqi/env
```

## Reverse Proxy (TLS Termination)

Keep Qooqi bound to `127.0.0.1:3773` on the host, set `QOOQI_AUTH_TOKEN` and `QOOQI_PUBLIC_URL=https://qooqi.example.com`, and proxy both HTTP and WebSocket upgrades (`/ws`) over TLS.

Example **Caddyfile**:

```caddyfile
qooqi.example.com {
    reverse_proxy 127.0.0.1:3773
}
```

Example **nginx** location block:

```nginx
location / {
    proxy_pass http://127.0.0.1:3773;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
}
```

## Managing Paired Remote Devices

All remote-access CLI commands talk only to the verified local loopback server (pass `--home-dir /var/lib/qooqi` or run with `QOOQI_HOME` matching the running server):

```sh
qooqi remote list                                                   # list pending invitations and paired devices
qooqi remote code                                                   # issue a single-use pairing code / QR code
qooqi remote approve --invite-id INVITE_ID --device-jkt DEVICE_JKT  # approve a pending device request
qooqi remote reject --invite-id INVITE_ID                           # cancel a pending invitation
qooqi remote revoke --device-jkt DEVICE_JKT                         # revoke one paired device immediately
qooqi auth logout                                                   # sign out the host and stop all remote connections
```

In Docker, prefix each command with `docker exec -it qooqi` (for example, `docker exec qooqi qooqi remote revoke --device-jkt <DEVICE_JKT>`).

## Backups and Upgrades

### Backups

All durable Qooqi state lives under `QOOQI_HOME` (`/data` in Docker, `/var/lib/qooqi` on VPS), including `userdata/state.sqlite`, `userdata/secrets/`, and `userdata/attachments/`.

1. Stop the service briefly for a clean SQLite snapshot (or use SQLite's online `.backup` command):

   ```sh
   # systemd VPS
   sudo systemctl stop qooqi.service
   sudo tar -czf "/root/qooqi-backup-$(date +%Y%m%d-%H%M%S).tar.gz" -C /var/lib qooqi
   sudo chmod 0600 /root/qooqi-backup-*.tar.gz
   sudo systemctl start qooqi.service
   ```

   ```sh
   # Docker Compose
   docker compose stop qooqi
   docker run --rm -v qooqi-data:/data:ro -v "$PWD:/backup" alpine \
     tar -czf "/backup/qooqi-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
   chmod 0600 qooqi-data-*.tar.gz
   docker compose start qooqi
   ```

2. Treat backup archives as sensitive credentials (`0600`), because `userdata/secrets/` contains host identity keys and account tokens.
3. Database utilities ship inside `@qooqi/cli` and the Docker image:
   - `qooqi-compact-database`: compact the SQLite database offline.
   - `qooqi-restore-migration-backup`: restore a pre-migration SQLite backup if needed.

### Upgrades

- **Docker Compose**: update `QOOQI_IMAGE` in `.env` to the new release tag, back up `/data`, then run:

  ```sh
  docker compose pull qooqi
  docker compose up -d qooqi
  curl --fail http://127.0.0.1:3773/health
  ```

- **VPS (`systemd`)**: back up `/var/lib/qooqi`, then re-run `install-vps.sh --version <new-version>` (re-piping `--claim-token-stdin` if your `/etc/qooqi/env` stores `QOOQI_AUTH_TOKEN`, or run `sudo npm install -g @qooqi/cli@<new-version> && sudo systemctl restart qooqi.service` to keep `/etc/qooqi/env` untouched).

Container images are validated on pull requests and published multi-arch on `v*` tags by [.github/workflows/docker-image.yml](../.github/workflows/docker-image.yml). For desktop flavor release policies, see [docs/remote.md](remote.md).
