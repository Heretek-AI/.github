#!/usr/bin/env bash
# Makes a Debian 13 container on Proxmox, puts a web server in it and visits it.
# Used by .github/workflows/proxmox-selftest.yml, and a short example of a test.
set -euxo pipefail

pveversion
pveam update
template="$(pveam available --section system | awk '/debian-13-standard.*amd64/ {print $2}' | tail -n 1)"
pveam download local "$template" >/dev/null

pct create 100 "local:vztmpl/$template" --unprivileged 1 --features nesting=1 --memory 512 \
  --rootfs local:4 --net0 name=eth0,bridge=vmbr0,ip=dhcp
pct start 100
for _ in $(seq 30); do
  pct exec 100 -- getent hosts deb.debian.org && break
  sleep 1
done
pct exec 100 -- bash -c 'apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq nginx-light >/dev/null'

# From Proxmox, over the bridge, as a visitor on a home network would.
visit() {
  local address
  for _ in $(seq 30); do
    address="$(pct exec 100 -- hostname -I | awk '{print $1}')" || true
    [[ -n "$address" ]] && curl -fsSI --max-time 5 "http://$address" && return
    sleep 1
  done
  return 1
}

visit
pct reboot 100
visit
