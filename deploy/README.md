# Tailscale-only deployment: 100.64.24.90

This deployment uses the current source snapshot, including local session UI and fork fixes.
Build only on the remote machine; never run the production build in the local dev checkout.

- SSH: `q9527@100.64.24.90`
- Compose: `/home/q9527/apps/pi-web/compose.yaml`
- Source snapshot: `/home/q9527/apps/pi-web/releases/20261006-2`
- Image: `pi-web:20261006-2` (previous `pi-web:20261006-1` retained for rollback)
- Private entry: `https://vmi2984798-dev.taile84c33.ts.net/`
- Backend: **127.0.0.1:30141 only**, using host networking; no Docker port publishing.
- Runtime: UID/GID 1000, Node 22, pinned Pi packages from package-lock.json.
- Agent CLIs in the image: Codex 0.160.0, Claude Code 2.1.287.
- Remote home is mounted at its existing path so project files, sessions and configuration survive container replacement. Existing remote files are not overwritten. No Mac credentials or conversations are copied by this deployment.
- Web password: `/home/q9527/.config/pi-web/server.env` (0600); do not commit or print this file in logs.
- PWA identity: `PI_WEB_INSTANCE_NAME=VMI` in that same env file adds `Pi VMI` to the mobile home screen and a `VM` icon badge. Other instances can choose their own name; omit it to keep the original name and icon.

## Start and verify

```bash
cd /home/q9527/apps/pi-web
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

The status must say `tailnet only`. Do not enable `tailscale funnel` and do not change the backend bind address to `0.0.0.0`. If Tailscale asks for HTTPS feature approval, follow its printed admin URL. The app password is still required after Tailscale permits a connection. Tailnet sharing/access policies control which devices can reach the service.

## Operations

```bash
cd /home/q9527/apps/pi-web
docker compose restart
docker compose stop
docker compose logs --tail=100 -f
```

Sign into Pi model providers through Settings in the remote web app. For CLI authentication use `docker exec -it pi-web claude` or `docker exec -it pi-web codex login --device-auth`. This is a separate machine: Mac paths such as `/Volumes/T7/...` do not exist here unless separately mounted or copied.

For an update, stage a new source snapshot and build a new image tag, change `image` in compose.yaml, then run `docker compose up -d`. Keep the previous tag for rollback. Restarting interrupts running agent processes; do it when their work is finished. Container replacement preserves data under the mounted remote home.

## Verification on 2026-10-02

Production build and TypeScript validation passed. Container `pi-web` is running with `unless-stopped`; Docker is enabled at boot. Verified login page 200, unauthenticated `/api/home` 401, login 200, authenticated `/api/home` and workspace page 200. Native PTY smoke check passed; both pinned CLI versions execute. `ss` confirms only `127.0.0.1:30141`, and a direct request from the Mac to `100.64.24.90:30141` is refused.

Tailnet HTTPS is enabled and serves the password-protected app at the private entry above.

## Performance fix on 2026-10-06

Project-rail Git badges use the batched Git overview (one status command per project instead of several per project) and the same refresh signal as the file explorer. The 15-second result cache has been removed: overlapping requests share only the same in-flight read, while a server-wide four-command limit prevents bursts across tabs. The previous image remains available for rollback. The current image passed the production build and TypeScript check; 20 consecutive local entry requests succeeded after deployment with an empty listen queue.
