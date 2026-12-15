# Qooqi for Umbrel

One-click self-hosting manifest for running the official Qooqi headless server (`@qooqi/cli`) on UmbrelOS.

This package wraps Qooqi's official multi-arch (`linux/amd64`, `linux/arm64`) container image `ghcr.io/smolboon/qooqi-server` built from [Dockerfile](../../Dockerfile). For standalone Docker Compose and Linux `systemd` deployments, see [docs/self-hosting.md](../../docs/self-hosting.md) and [deploy/docker/docker-compose.yml](../docker/docker-compose.yml).

## Files

| File                                       | Purpose                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| [umbrel-app.yml](./umbrel-app.yml)         | Umbrel App Store manifest (v1) metadata, port (`3773`), and MIT license metadata |
| [docker-compose.yml](./docker-compose.yml) | Hardened `server` service + Umbrel `app_proxy` port mapping and `/health` probe  |
| [exports.sh](./exports.sh)                 | Non-secret service-discovery environment variables sourced by UmbrelOS           |

## Security Defaults

- **Non-root execution**: Runs as UID/GID `10001:10001` (`qooqi`) with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, and a `nosuid,nodev` `/tmp` tmpfs.
- **No host networking or privileged mode**: The `server` container publishes no host ports directly; all HTTP and WebSocket access flows through Umbrel's `app_proxy` (`qooqi_server_1:3773`).
- **Zero hardcoded secrets**: `QOOQI_AUTH_TOKEN` defaults to Umbrel's per-installation `${APP_PASSWORD}` (or an explicit `APP_QOOQI_AUTH_TOKEN` override). Never commit real tokens into manifest files.
- **Fail-closed remote access**: `QOOQI_ALLOW_INSECURE_REMOTE` defaults to `false`. Set `APP_QOOQI_PUBLIC_URL=https://qooqi.example.com` when terminating TLS in front of Umbrel, or set `APP_QOOQI_ALLOW_INSECURE_REMOTE=true` explicitly when accessing Umbrel strictly over a trusted LAN behind `app_proxy`.
- **Isolated private state**: All SQLite state, host secrets, and attachments persist inside `${APP_DATA_DIR}/data` mounted at `/data` (`QOOQI_HOME=/data`), plus `${APP_DATA_DIR}/home` at `/home/qooqi`. If pre-creating host directories manually, grant ownership to UID/GID `10001:10001` and mode `0700`.

## Configuration Variables

| Variable                          | Default           | Description                                                                    |
| --------------------------------- | ----------------- | ------------------------------------------------------------------------------ |
| `APP_QOOQI_AUTH_TOKEN`            | `${APP_PASSWORD}` | Auth token passed to `QOOQI_AUTH_TOKEN`                                        |
| `APP_QOOQI_PUBLIC_URL`            | `""`              | Optional HTTPS root origin (for example `https://qooqi.example.com`)           |
| `APP_QOOQI_ALLOW_INSECURE_REMOTE` | `false`           | Opt in to LAN-only HTTP behind `app_proxy` when no HTTPS origin is set         |
| `APP_QOOQI_REMOTE_CONNECTIONS`    | `0`               | Set to `1` to enable Qooqi Managed Remote pairing (`qooqi auth --device-code`) |
| `APP_QOOQI_ACCOUNT_URL`           | `""`              | Optional self-hosted Qooqi account API origin override                         |

## Health & Backups

- Health endpoint: `GET http://127.0.0.1:3773/health` inside the container (checked every 30s).
- Backups: Stop the Umbrel app briefly, archive `${APP_DATA_DIR}/data` with mode `0600`, and restart the app. Treat backup archives as sensitive credentials because `/data/userdata/secrets/` contains host identity keys.

## License

MIT — see [LICENSE](../../LICENSE).
