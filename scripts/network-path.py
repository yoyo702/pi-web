"""Optional systemd socket-activated Tailscale status reader. Returns a label only."""
import json
import subprocess
import sys


def connection_type(address):
    status = subprocess.run(
        ["/usr/bin/tailscale", "status", "--json"], capture_output=True,
        check=True, timeout=1, stdin=subprocess.DEVNULL
    )
    for peer in json.loads(status.stdout).get("Peer", {}).values():
        if address not in peer.get("TailscaleIPs", []) or not peer.get("Active"):
            continue
        if peer.get("CurAddr"):
            return "direct"
        if peer.get("PeerRelay"):
            return "peer-relay"
        if peer.get("Relay"):
            return "derp"
    return "unknown"


if __name__ == "__main__":
    try:
        print(connection_type(sys.stdin.readline(64).strip()))
    except (OSError, ValueError, subprocess.SubprocessError):
        print("unknown")
