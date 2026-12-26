# Hub deployment

How to run the hub and reach it over Tailscale. What the hub is and how to use it: [docs/product/hub.md](../docs/product/hub.md) (Chinese). For the pi-web of a machine itself, see [README.md](README.md).

**None of these steps has been carried out yet.** The production build itself was tested on 2026-12-25 with two machines on one computer, over plain HTTP on loopback, without systemd, containers or Tailscale. Do the checks of the recipe you choose.

## Where to run it

Whoever gets the hub's files, its password or the cookie of a signed-in browser controls every machine. Files are kept apart by a system user of their own. **The cookie is not: browsers send it to every port of the hub's host name.** Any program that answers under that name can read it, and a page in one of the hub's frames can make the browser contact it.

| Choice | Use it when |
|---|---|
| [A machine without agents](#a-a-machine-without-agents) | You have one. This is the simplest strong choice |
| [Its own tailnet name, in containers](#b-its-own-name-on-a-machine-with-agents) | The hub has to run on a machine with agents, such as `dev1`, **and that machine passes [the checks](#first-can-the-agents-become-root)** |
| [The name of a machine with agents](#c-weaker-the-machines-own-name) | Only if you accept that its agents may be able to take over the hub |

**For one person in their own network, running agents and the hub on the same Mac is fine**: `tianforge install`, then `tianforge hub install`, see [docs/product/hub.md](../docs/product/hub.md). The agents there can then reach every connected machine. The recipes below are for when they must not.

For all of them:

- Every machine needs a pi-web that supports the hub. **Updating it means restarting pi-web, which ends its running tasks and terminals.** Do that when their work is finished.
- HTTPS certificates must be enabled for the tailnet.
- The tailnet's access rules must let your devices reach the hub, and the hub reach the machines.
- No recipe protects the computer you open the hub on. Agents that run there as your user may read the browser's data or control it, and with it the hub.

### The password

Long and random: in recipes A and C, programs on the same machine can get around the limit on failed sign-ins. This creates one in a file only root can read:

```bash
sudo sh -c 'umask 077; echo "PI_WEB_HUB_PASSWORD=$(openssl rand -base64 24)" > /etc/pi-web-hub.env'
sudo cat /etc/pi-web-hub.env      # for your password manager
```

### Where the source comes from

Agents must not be able to change what the hub runs. Clone it from your Git hosting, or from a machine without agents, as described in the recipes. Do not use a checkout that agents can write to, and do not build as their user. Compare `git rev-parse HEAD` with the commit you expect.

## Serve entries

The default workspace uses only the main Hub entry (30140). Requests for each machine, including event streams and terminal WebSockets, use `/api/hub/nodes/<machine-id>/api/…`. Keep that path intact when proxying.

The additional entries below apply only to legacy `PI_WEB_HUB_MACHINE_UI=frames` or `remote` deployments. In those modes each external port must match its internal port. Machines receive ports starting at 30151.

- **Add an entry only once its machine is connected.** Without the entry the machine shows as online, but its page says that it did not load and names the address with the port you need.
- **Remove the entry when you remove the machine.**

An entry whose port the hub does not use is an open door unless the hub has a network of its own (recipe B): any program of that computer can listen on `127.0.0.1:3015x`, and Tailscale would publish it with a valid certificate under the hub's name. There it could show a false sign-in page, and would receive the cookie. The same is true for all entries while the hub is stopped.

`tailscale serve status` must say `tailnet only`; do not use `tailscale funnel`.

## A. A machine without agents

It must not run agents or anything else you do not trust, also not under another user.

Needs Node.js 22.19.0 or newer in a place every user can read, such as `/usr/bin/node`. One user runs the hub, another one builds it:

```bash
sudo useradd --system --create-home --home-dir /var/lib/pi-hub --shell /usr/sbin/nologin pi-hub
sudo useradd --system --create-home --home-dir /var/lib/pi-build --shell /usr/sbin/nologin pi-build
sudo chmod 0700 /var/lib/pi-hub

sudo -H -u pi-build git clone <source> /var/lib/pi-build/pi-web
sudo -H -u pi-build sh -c 'cd ~/pi-web && npm ci && npm run build'
sudo mkdir -p /opt/pi-web-hub
sudo rsync -a --delete --chown=root:root --chmod=go=rX --exclude .git --exclude '.env*' --exclude .next/cache --exclude .next/dev /var/lib/pi-build/pi-web/ /opt/pi-web-hub/
```

Create [the password](#the-password), then start the service and the first entry:

```bash
sudo cp /opt/pi-web-hub/deploy/pi-web-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pi-web-hub
journalctl -u pi-web-hub -n 20    # "Ready on http://127.0.0.1:30140 (hub)"

sudo tailscale serve --bg --https=30140 http://127.0.0.1:30140
```

Legacy frame mode only, after connecting a machine and after removing it

```bash
sudo tailscale serve --bg --https=30151 http://127.0.0.1:30151
sudo tailscale serve --https=30151 off
```

Open the hub at **`https://<name>.ts.net:30140`**, with the full name from `tailscale serve status`.

Check:

```bash
sudo ss -lntp                     # the hub on 127.0.0.1 only, Tailscale (also on the hub's ports), and nothing you do not know
sudo tailscale serve status       # an entry for the hub and each connected machine, no others
sudo -u nobody cat ~pi-hub/.pi-web/hub/hub.json    # Permission denied
```

To update, repeat the build and the `rsync`, then `sudo systemctl restart pi-web-hub`.

## B. Its own name on a machine with agents

Two containers, in [hub.compose.yaml](hub.compose.yaml): the hub, and a Tailscale of its own that makes it a separate device named `pi-hub`. Both share one network, apart from that of `dev1`. So nothing else answers under the hub's name, and no program of `dev1` can take the hub's ports, also while it is stopped.

Programs of `dev1` can still open the hub at its tailnet address, like any device in the tailnet, unless an access rule forbids `dev1` to reach `pi-hub`. They then need the password.

### First: can the agents become root?

If they can, this recipe protects nothing. The question is about **the user of `dev1` whose files the agents can write**, whichever way the agents themselves run. An agent that can change that user's shell or SSH files can do whatever the user may do, at the latest when they sign in the next time. Access to Docker is the same as being root.

Check in a login on `dev1` itself, over SSH, as that user:

```bash
sudo -n true      # must fail
docker ps         # must fail
id -nG            # must not list docker, sudo, wheel, admin or lxd
```

The user must not have `sudo` rights at all, also not with a password, which a changed shell file could record.

**Do not check in a pi-web terminal.** If pi-web runs in a container, as in [README.md](README.md), the terminal shows the container: `sudo` and `docker` are missing there and the groups are others, so everything looks fine. But that container can write the user's whole home on the host, and the README runs `docker compose` without `sudo`. **So a machine set up like the README probably fails.**

If a check fails, the hub is not protected on this machine, neither by this recipe nor by a separate user. Then:

- **Use a machine without agents** (recipe A). This is the better way.
- **Or take the rights away first.** Remove the user from `docker` and `sudo`, end all their sessions, and check again. That has a price:
  - The README's steps to start, restart, update, read logs and sign in the CLIs use `docker` as this user. They then need another, administrative account.
  - The agents must not be able to write that account's home, and you must not switch to it from the agents' user.
  - The README's `compose.yaml`, `server.env` and source snapshots are in the home the agents can write. Whoever starts Docker with them as an administrator gives the agents root again. They have to move to a folder of root.
  - It does not undo what an agent may have done with these rights before. If you cannot rule that out, do not use this machine.

### Install

All of this from an administrative account whose home the agents cannot write. Get the source as root, and create the hub's user. It has to exist on `dev1` itself, so that no agent gets the same numeric id: a process with that id could read the hub's data and password through `/proc`.

```bash
sudo git clone <source> /opt/pi-web-hub
sudo useradd --system --create-home --home-dir /var/lib/pi-hub --shell /usr/sbin/nologin pi-hub
sudo chmod 0700 /var/lib/pi-hub
sudo install -d -m 0700 /var/lib/pi-hub-tailscale
echo "PI_HUB_IDS=$(id -u pi-hub):$(id -g pi-hub)" | sudo tee /opt/pi-web-hub/deploy/.env
```

Create [the password](#the-password), and in the Tailscale admin console an [auth key](https://tailscale.com/docs/features/access-control/auth-keys) that is **not reusable**. It is worthless once it was used:

```bash
sudo install -m 0600 /dev/null /etc/pi-web-hub-tailscale.env
sudoedit /etc/pi-web-hub-tailscale.env      # TS_AUTHKEY=tskey-auth-…
```

See first whether containers get out to the internet at all:

```bash
sudo docker run --rm --entrypoint wget tailscale/tailscale:stable -q -O /dev/null https://login.tailscale.com && echo reachable
```

If not, the machine's firewall or forwarding rules stop Docker's own networks, and this recipe cannot work before that is solved. Do not use `network_mode: host` instead: it removes the separation.

The build may not reach Debian's servers through Docker's default network. If that happens, build separately and leave out `--build` below:

```bash
cd /opt/pi-web-hub
sudo docker build --network host -t pi-web-hub -f deploy/hub.Dockerfile .
```

Start both, then add the hub's entry. The entries are kept in `/var/lib/pi-hub-tailscale`:

```bash
cd /opt/pi-web-hub/deploy
sudo docker compose -f hub.compose.yaml up -d --build
sudo docker compose -f hub.compose.yaml logs hub      # "Ready on http://127.0.0.1:30140 (hub)"
sudo docker compose -f hub.compose.yaml exec tailscale tailscale serve --bg --https=30140 http://127.0.0.1:30140
sudo docker compose -f hub.compose.yaml exec tailscale tailscale serve status
```

Legacy frame mode only, after connecting a machine and after removing it

```bash
sudo docker compose -f hub.compose.yaml exec tailscale tailscale serve --bg --https=30151 http://127.0.0.1:30151
sudo docker compose -f hub.compose.yaml exec tailscale tailscale serve --https=30151 off
```

Open the hub at **`https://pi-hub.<tailnet>.ts.net:30140`**. If `pi-hub` was taken, Tailscale adds a number; `serve status` shows the name.

In the admin console, turn off key expiry for `pi-hub`, or it leaves the tailnet after 180 days.

### Check

In a login on `dev1` itself as the agents' user, again not in a pi-web terminal, all of these must fail:

```bash
sudo -n true
docker ps
cat ~pi-hub/.pi-web/hub/hub.json
cat /etc/pi-web-hub.env
curl http://127.0.0.1:30140/
```

As an administrator, in `/opt/pi-web-hub/deploy`:

```bash
# Is it in the tailnet? Lists the machines. If not, see `logs tailscale`:
sudo docker compose -f hub.compose.yaml exec tailscale tailscale status
# Only the hub on 127.0.0.1 (30140 and one port per machine), Tailscale, and probably Docker's DNS on 127.0.0.11:
sudo docker compose -f hub.compose.yaml exec tailscale netstat -lnt
# The hub finds the machines by name; prints a status such as 200:
sudo docker compose -f hub.compose.yaml exec hub node -e "fetch('https://<machine>.ts.net/login').then((answer) => console.log(answer.status))"
```

Restart `dev1` once when its work allows it, and see that both containers come back. The hub cannot start without the other one; `sudo docker compose -f hub.compose.yaml up -d` repairs that. The hub also has to be restarted if only the `tailscale` container was, since it still has the old network.

To update: `sudo git -C /opt/pi-web-hub pull --ff-only`, compare the commit, then build and start as above.

### Why not a second tailscaled without containers

Tailscale can run a second time on a machine in [userspace networking](https://tailscale.com/docs/concepts/userspace-networking) mode, with another name. That is not enough here. Connections to ports without a Serve entry are then [passed on to the same port of `127.0.0.1`](https://github.com/tailscale/tailscale/blob/main/wgengine/netstack/netstack.go), so everything that listens on `dev1`'s loopback address answers under the hub's name. And while the hub is stopped, any program can take its ports.

## C. Weaker: the machine's own name

Recipe A on `dev1` itself, opened at `https://dev1.<tailnet>.ts.net:30140`. The separate user protects the hub's files, if the agents [cannot become root](#first-can-the-agents-become-root). But:

- `dev1`'s own pi-web and every development server under that name receive the hub's cookie when they are opened over HTTPS. The agents' user can read what those programs receive, and with the cookie control all machines for up to 24 hours. Not opening them yourself is not enough, because a page in one of the hub's frames can load them.
- While the hub is stopped, any program of `dev1` can take its ports, and Tailscale publishes it under the hub's name. After a restart it can be faster than the hub.

So this separates the hub from agents that make mistakes, not from an agent that was taken over. Behind Tailscale Serve the cookie is marked `Secure`, which only keeps it away from plain HTTP.

## Add the machines

For each machine, open its pi-web directly, create a link under Settings → Remote access → Connect to a hub, and paste it into the hub.

- **A machine behind Tailscale Serve**, such as the one in [README.md](README.md), or `dev1`'s own pi-web: open it at its `https://….ts.net` address. The link then has that address, and its certificate needs no confirmation.
- If the hub reaches the machine at another address, replace what comes before `/hub-link` in the link. In recipe B, `127.0.0.1` is the hub's own container, not `dev1`.

Then sign in to the hub in a browser, open each machine, type something in a terminal, and answer a confirmation, for example by discarding a change in Git Review. In Safari too, which so far was only tested with Playwright's WebKit.

## Operation

- **Restarting the hub** interrupts the pages for a moment. Work on the machines goes on, and nobody has to sign in again.
- **Versions**: hub and machines may differ; if two do not work together, the hub says so.
- **Data** is in `/var/lib/pi-hub/.pi-web/hub`. A backup of it is as sensitive as the hub itself. If a file is damaged, the hub leaves it as it is, does not start and says which one it is. Never let two hubs use the same folder: the one whose file was changed by the other refuses to save until it is restarted.
- **Change the password**: edit the file, then restart (in recipe B with `up -d --force-recreate`). Every browser has to sign in again; the machines stay connected. This is also how to shut out a lost or stolen device that was signed in.
- **If the hub may have been compromised**: on every machine, directly, Settings → Devices → Disconnect the hub. That ends its access at once. It does not undo what was done through it: look for signed-in devices, terminals and files you do not know.

## macOS

There is no recipe for a Mac that also runs agents: Docker Desktop belongs to the user who started it, so its containers are open to that user's agents. Use another machine.

On a Mac without agents, recipe A applies with these differences. None of this was tried.

- Create the user with `sysadminctl` and set its home to `0700`; home folders are readable for others by default.
- Instead of systemd, use a launch daemon in `/Library/LaunchDaemons` with `UserName`, `RunAtLoad` and `KeepAlive`. A launch *agent* only runs while somebody is logged in.
- launchd has no `EnvironmentFile`. Do not put the password into the plist, which others can read. Start a small script that reads it from a file only the hub's user can read, and then runs the command with `exec`.
- The computer must not sleep.
