# Relay deployment

A relay lets browsers open a hub from anywhere, at `https://<hub id>.relay.example.com`, without reading what passes. What it is: [docs/product/relay.md](../docs/product/relay.md) (Chinese).

**Not yet carried out on a real server.** Use Let's Encrypt's test service first (`TIANFORGE_RELAY_ACME_STAGING=1` on the relay, and on the hub for its certificate), then switch.

## What it needs

- A server with a good connection to both the hub and your devices. Everything passes through it.
- A name and every name under it pointing at the server: `relay.example.com` and `*.relay.example.com` (A/AAAA records).
- Ports 80 and 443 open, used by nothing else. Port 80 is where Let's Encrypt checks certificates, the relay's own and each hub's.
- Nothing else: the relay is one static program. No Node, no repository on the server.

## Build it

On any computer with Go, from this repository:

```bash
cd relay
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=$(git describe --always)" -o tianforge-relay .
scp tianforge-relay root@relay.example.com:/usr/local/bin/
```

Use `GOARCH=arm64` for an ARM server. `go test ./...` in `relay/` runs its own tests; `npm test` also runs the hub against it when Go is installed.

## Run it

As a user of its own, with systemd (`/etc/systemd/system/tianforge-relay.service`):

```ini
[Unit]
Description=TianForge relay
After=network-online.target
Wants=network-online.target

[Service]
User=tianforge-relay
Environment=TIANFORGE_RELAY_DOMAIN=relay.example.com
Environment=TIANFORGE_RELAY_DATA=/var/lib/tianforge-relay
Environment=TIANFORGE_RELAY_ACME_EMAIL=you@example.com
ExecStart=/usr/local/bin/tianforge-relay run
AmbientCapabilities=CAP_NET_BIND_SERVICE
StateDirectory=tianforge-relay
StateDirectoryMode=0700
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=on-failure
KillSignal=SIGTERM
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --no-create-home tianforge-relay
sudo systemctl daemon-reload && sudo systemctl enable --now tianforge-relay
journalctl -u tianforge-relay -f      # "Relay ready …"
curl https://relay.example.com/v1     # {"relay":"tianforge","protocol":1,…}; the first request gets the certificate
```

Then print the link for the hubs, as the same user and with the same settings:

```bash
sudo -u tianforge-relay env TIANFORGE_RELAY_DOMAIN=relay.example.com TIANFORGE_RELAY_DATA=/var/lib/tianforge-relay \
  /usr/local/bin/tianforge-relay link
```

Paste it into the hub: Manage machines → Hub devices & pairing → Relay. **Whoever has the link can put a hub on the relay**, though not open yours. `tianforge-relay new-key` makes a new key; restart the relay and paste the new link into each hub.

## Several relays and a name of your own

Set up each relay as above, one per region, and add each one's link to the hub. For one address that leads to the nearest, give the hub a name of your own (Relays → Name of your own) and at your DNS provider add:

- `_tianforge.hub.example.com` TXT `tianforge-hub=<hub id>`, as the hub's page shows it. A relay gives the name to a hub only while this record names it.
- `hub.example.com` CNAME by region line, for example mainland → `relay-cn.example.com`, elsewhere → `relay-hk.example.com`.

A relay in mainland China that answers on ports 80 and 443 needs the domain registered (ICP). `TIANFORGE_RELAY_RESOLVER=1.1.1.1:53` makes a relay ask that DNS server instead of the system's.

Other settings: `TIANFORGE_RELAY_PORT` / `TIANFORGE_RELAY_HTTP_PORT` (443/80), `TIANFORGE_RELAY_HOST` (all addresses), `TIANFORGE_RELAY_CERT` and `TIANFORGE_RELAY_KEY` for a certificate of your own instead of Let's Encrypt (the hubs still get theirs from Let's Encrypt through port 80).

## Checks

- `curl -I http://relay.example.com/` answers 301 to https.
- In the hub, the relay shows Connected and a certificate date. Opening the address without a device certificate gives 403. Add the phone under Device certificates, install the file, then open the address off your network and sign in.
- Stopping the service tells the hubs (drain); they sign in again once it is back.
- Let's Encrypt allows 50 certificates a week per registered domain; each hub takes one, renewed 30 days before it ends.
