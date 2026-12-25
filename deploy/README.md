# Docker deployment on a Linux server

Runs TianForge pi in a container, reachable only through Tailscale. Addresses, user names and paths below are placeholders: keep the real ones, and notes about your own servers, in `deploy/private/`, which Git ignores.

| Placeholder | Meaning |
|---|---|
| `<user>` | The Linux user whose projects and sessions are used, with UID/GID 1000 |
| `<server>` | The server's tailnet name, `<name>.<tailnet>.ts.net` |

- The backend listens on **127.0.0.1:30141 only**, using host networking; no Docker port is published.
- The user's home is mounted at its existing path, so project files, sessions and configuration survive container replacement.
- The web password is in `/home/<user>/.config/pi-web/server.env` as `PI_WEB_PASSWORD=…` (mode 0600). Do not commit it or print it in logs.
- `PI_WEB_INSTANCE_NAME` in the same file adds a short name to the mobile home screen icon. Omit it to keep the original name and icon.

## Install

Build on the server, from a source snapshot:

```bash
docker build -t pi-web:<version> -f deploy/Dockerfile .
```

If the build cannot reach Debian's servers through Docker's default network, add `--network host`.

Create `.env` next to `compose.yaml`, then start:

```bash
cat > .env <<'EOF'
PI_WEB_IMAGE=pi-web:<version>
PI_WEB_USER_HOME=/home/<user>
PI_WEB_ALLOWED_HOSTS=<server>
EOF
docker compose up -d
curl -I http://127.0.0.1:30141/
ss -lnt 'sport = :30141'
docker compose logs --tail=50
```

An administrator must enable the private HTTPS proxy once:

```bash
sudo tailscale serve --bg http://127.0.0.1:30141
tailscale serve status
```

The status must say `tailnet only`. Do not enable `tailscale funnel` and do not change the backend bind address to `0.0.0.0`. If Tailscale asks for HTTPS feature approval, follow its printed admin URL. The app password is still required after Tailscale permits access.

## Operations

```bash
docker compose restart
docker compose stop
docker compose logs --tail=100 -f
```

Sign into Pi model providers through Settings in the web app. For the CLIs use `docker exec -it pi-web claude` or `docker exec -it pi-web codex login --device-auth`.

To update, build a new image tag, change `PI_WEB_IMAGE` in `.env`, then run `docker compose up -d`. Keep the previous tag for rollback. Restarting interrupts running agents and terminals; do it when their work is finished.
