# Tailscale-only deployment: 100.64.24.90

This deployment uses a source snapshot including project session groups, grouped conversation creation, Fork group inheritance, activity counts, the skill picker and earlier recovery/authentication fixes.
Build only on the remote machine; never run the production build in the local dev checkout.

- SSH: `q9527@100.64.24.90`
- Compose: `/home/q9527/apps/pi-web/compose.yaml`
- Source snapshot: `/home/q9527/apps/pi-web/releases/20261124T145557Z-session-groups`
- Image: `pi-web:20261124T145557Z-session-groups` (previous `pi-web:20261122T083748Z-model-auth-fix` retained for rollback)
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

## Session groups deployed on 2026-11-24

Deployed the current working-tree snapshot as `20261124T145557Z-session-groups`. Source fingerprint: `7b228fa17c88423174d727aeccadf51dfdcadce3c952f88719d6117a26d5fdc9`; archive SHA-256: `959f10c70f63e62a8f04413642cac2d828f3756b133138a6663a15536dd08a1b`. The remote build reused existing dependencies after verifying unchanged package.json/package-lock.json hashes. No local credentials or conversations were transferred.

Includes feature groups with independent nested Fork collapse, grouped empty-conversation creation, inheritance through both Fork entry points, single-session/whole-subtree moves including archived descendants, collapsed-header activity counts, and the skill picker with All / Project / Global tabs. Mobile session selection also consumes the overlay's temporary history entry before navigation so closing the drawer does not restore the old URL.

Production build and typecheck passed, as did 62 related tests inside the new Linux image with networking disabled. Local verification covered the full 944-test suite, the additional assignment rollback case, desktop/mobile group workflows, mobile back navigation and lint. The switch confirmed zero Pi, terminal, Codex and Claude tasks. Authenticated home, groups, running status, memory status and all nine production script assets passed; an invalid grouped-session POST correctly returned 400 and an unauthenticated API returned 401. Seven deployed source hashes matched the snapshot. The model list still contains 11 available models, and remote model/auth/settings files were unchanged. The backend remains on `127.0.0.1:30141`, with explicit GC and an 8240 MiB heap limit.

An initial verification queried an unauthorized home directory for models and triggered automatic rollback; verification was corrected to use an existing session workspace before the successful switch. The final report is `deployment.json` in the release directory. Rollback configuration: `/home/q9527/apps/pi-web/compose.yaml.before-20261124T145557Z-session-groups`; the previous image remains available. Existing remote environment, custom allowed hosts and mounted-home data were preserved.

## Recovery fixes deployed on 2026-11-22

### Follow-up: saved provider authentication

Current release: `20261122T083748Z-model-auth-fix`, source fingerprint `5bb04c9a91b18cc8fd25aca82b0c54d663c2aba0aa6d0ea3084fffba0c9f991c`. Model switching now refreshes the existing session's ModelRuntime locally before looking up and authenticating even a known model. Saving/rotating/removing a key therefore does not leave the model picker and the session using different configuration snapshots. Extensions, pending questions and queues are preserved.

All 934 local tests passed, plus 18 related tests inside the new Linux image; production build, typecheck, lint and post-switch health checks passed. The image reused the preceding release's build cache after verifying unchanged package.json/package-lock.json hashes. Deployment waited for the running task to finish. Environment and credentials stayed on the mounted remote home. Rollback compose: `/home/q9527/apps/pi-web/compose.yaml.before-20261122T083748Z-model-auth-fix`; the preceding image remains available.

### Initial recovery release

Deployed the current working-tree snapshot as `20261122T075322Z-recovery-fix`. Source fingerprint: `afa168ee98e5ebb30b222a4a6386fd0a3d896389447fbd1ea96ada12d6cdd19c`; archive SHA-256: `c24fab4e95fbd74a656beae1c64de5ef7f521e9197de39b7ee33051dae0b4e8f`. No local credentials or sessions were transferred. Existing remote environment, allowed hosts and mounted home were preserved.

The remote production build passed. Docker's default build network could not reach Debian repositories; rebuilding with `docker build --network host` succeeded. All 932 local tests passed, as did 63 context-recovery, request-diagnostics and CLI-dispatch tests inside the new Linux image with networking disabled.

The switch confirmed zero active Pi sessions, terminals, Codex runtimes and Claude runtimes. Login, authenticated home/status APIs, unauthenticated API rejection, script assets, four source-file hashes and loopback-only port binding passed verification. The launcher enables explicit GC and an 8240 MiB V8 heap limit. Detailed results are in the release's `deployment.json`; the old compose file is `/home/q9527/apps/pi-web/compose.yaml.before-20261122T075322Z-recovery-fix`.

Rollback from `/home/q9527/apps/pi-web` by restoring that compose backup to `compose.yaml` and running `docker compose up -d --no-deps pi-web`. The old image remains available.

## Verification on 2026-10-02

Production build and TypeScript validation passed. Container `pi-web` is running with `unless-stopped`; Docker is enabled at boot. Verified login page 200, unauthenticated `/api/home` 401, login 200, authenticated `/api/home` and workspace page 200. Native PTY smoke check passed; both pinned CLI versions execute. `ss` confirms only `127.0.0.1:30141`, and a direct request from the Mac to `100.64.24.90:30141` is refused.

Tailnet HTTPS is enabled and serves the password-protected app at the private entry above.

## Performance fix on 2026-10-06

Project-rail Git badges use the batched Git overview (one status command per project instead of several per project) and the same refresh signal as the file explorer. The 15-second result cache has been removed: overlapping requests share only the same in-flight read, while a server-wide four-command limit prevents bursts across tabs. The previous image remains available for rollback. The current image passed the production build and TypeScript check; 20 consecutive local entry requests succeeded after deployment with an empty listen queue.
