# Hub deployment

How to run the hub on one machine (called `dev1` here) and reach it over Tailscale. What the hub is and how to use it: [docs/product/hub.md](../docs/product/hub.md) (Chinese). For the pi-web of a machine itself, see [README.md](README.md).

**These steps have not been carried out yet**, and the hub has so far only run in development mode. Do the checks at the end.

## What it needs

- Node.js 22.19.0 or newer, in a place every user can read, such as `/usr/bin/node`. One from nvm in somebody's home does not work for another user.
- `dev1` in the tailnet, with HTTPS certificates enabled for it, and allowed to reach the other machines.
- On every machine a pi-web that supports the hub. **Updating it means restarting pi-web, which ends its running tasks and terminals.** Do that when their work is finished.

## A system user of its own

Whoever can read the hub's data controls every machine. If agents run on `dev1`, the hub must not run as their user:

```bash
sudo useradd --system --create-home --home-dir /var/lib/pi-hub --shell /usr/sbin/nologin pi-hub
sudo chmod 0700 /var/lib/pi-hub
```

This only helps if the agents' user cannot become root: with `sudo` without a password, or as a member of the `docker` group, it can read everything anyway. Then use a machine without agents for the hub.

## Install

Build in a checkout of its own, never in the one a development server runs in:

```bash
npm ci
npm run build
sudo mkdir -p /opt/pi-web-hub
sudo rsync -a --delete --chown=root:root --chmod=go=rX --exclude .git --exclude '.env*' --exclude .next/cache --exclude .next/dev ./ /opt/pi-web-hub/
```

The files belong to root, so that agents cannot change what the hub runs.

The password goes into a file only root can read. Choose a strong one that is used nowhere else:

```bash
sudo install -m 0600 -o root -g root /dev/null /etc/pi-web-hub.env
sudoedit /etc/pi-web-hub.env      # PI_WEB_HUB_PASSWORD='…'
```

Then the service:

```bash
sudo cp /opt/pi-web-hub/deploy/pi-web-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pi-web-hub
journalctl -u pi-web-hub -n 20    # "Ready on http://127.0.0.1:30140 (hub)"
```

## Tailscale Serve

The hub only listens on `127.0.0.1`. Tailscale Serve adds HTTPS and makes it reachable in the tailnet. The port numbers outside must be the same as inside, because the hub's page finds each machine by its port. So there is **one entry for the hub and one for every machine**:

```bash
sudo tailscale serve --bg --https=30140 http://127.0.0.1:30140
sudo tailscale serve --bg --https=30151 http://127.0.0.1:30151
sudo tailscale serve --bg --https=30152 http://127.0.0.1:30152
tailscale serve status
```

Machines get their ports in the order in which they are added, from 30151. A port is never used again, also after its machine was removed. **Adding a machine therefore means adding an entry.** You can add a few in advance; until a machine uses them they answer with an error. Without its entry, a machine shows as online, but its page says that it did not load and names the address that is missing.

The status must say `tailnet only`; do not use `tailscale funnel`. Remove an entry with `sudo tailscale serve --https=30152 off`.

Open the hub at **`https://<name>.ts.net:30140`**, with the full name from `tailscale serve status`. Names under `*.ts.net` are accepted without further settings.

## Add the machines

For each machine, open its pi-web directly, create a link under Settings → Remote access → Connect to a hub, and paste it into the hub.

- **A machine behind Tailscale Serve**, such as the one in [README.md](README.md): open it at its `https://….ts.net` address. The link then has that address, and its certificate needs no confirmation.
- **`dev1` itself** keeps running its own pi-web as its usual user and is added like any other machine. The hub can reach it directly: replace what comes before `/hub-link` in the link with `http://127.0.0.1:30141`.

## Check

As the user the agents run as, on `dev1`:

```bash
cat ~pi-hub/.pi-web/hub/hub.json              # Permission denied
cat /etc/pi-web-hub.env                       # Permission denied
ss -lnt | grep -E ':(30140|301[5-9][0-9])'    # the hub on 127.0.0.1 only
```

`ss` also lists Tailscale's own listeners on the tailnet address. The hub's log must not contain the warning that pi-web is used by the same system user.

In a browser: sign in, open each machine, type something in a terminal, and answer a confirmation, for example by discarding a change in Git Review. In Safari too, which has not been tested yet.

## Operation

- **Restarting the hub** interrupts the pages for a moment. Work on the machines goes on, and nobody has to sign in again.
- **Update**: build and `rsync` as above, then `sudo systemctl restart pi-web-hub`. Hub and machines may have different versions; if two do not work together, the hub says so.
- **Data** is in `/var/lib/pi-hub/.pi-web/hub`. A backup of it is as sensitive as the hub itself. If a file is damaged, the hub leaves it as it is, does not start and says which one it is. Never let two hubs use the same folder.
- **Change the password**: edit the file, then restart. Every browser has to sign in again; the machines stay connected.
- **If the hub may have been compromised**: on every machine, directly, Settings → Devices → Disconnect the hub. That ends its access at once.

## macOS

The hub itself is the same; what differs is the user and the service:

- Create a hidden or standard user for it, for example with `sysadminctl`, and set its home to `0700`. Home folders are readable for others by default.
- Instead of systemd, a launch daemon in `/Library/LaunchDaemons` with `UserName` set to that user, `RunAtLoad` and `KeepAlive`, running the same command. A launch *agent* would only run while somebody is logged in.
- launchd has no `EnvironmentFile`. Do not put the password into the plist, which others can read. Start a small script instead that reads it from a file only the hub's user can read, and then runs the command with `exec`.
- The computer must not sleep, or the hub is gone with it.
- The check is the same: the agents' user must not be able to read the hub's `hub.json`.

None of this was tried on a Mac.
