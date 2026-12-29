#!/usr/bin/env bash
# A throwaway Proxmox VE inside QEMU, for testing Proxmox scripts on a machine with KVM.
#
#   proxmox-vm.sh build          make a fresh Proxmox VE disk image (slow, cacheable)
#   proxmox-vm.sh start          boot a disposable copy of it
#   proxmox-vm.sh run CMD...     run a command inside as root
#   proxmox-vm.sh copy DIR DEST  copy a folder into it
#   proxmox-vm.sh stop           switch it off and throw the copy away
#
# The image never changes after `build`: `start` works on an overlay, so every
# start is a clean Proxmox. Containers inside get an address from QEMU's own
# DHCP server on vmbr0, as they would on a home network.
set -euo pipefail

STATE="${PROXMOX_VM_DIR:-$HOME/.cache/proxmox-vm}"
CPUS="${PROXMOX_VM_CPUS:-$(nproc)}"
MEMORY="${PROXMOX_VM_MEMORY:-6144}"
SSH_PORT="${PROXMOX_VM_SSH_PORT:-2222}"
SUITE=trixie
IMAGE_URL="https://cloud.debian.org/images/cloud/$SUITE/latest"
IMAGE_NAME=debian-13-genericcloud-amd64.qcow2
KEYRING_URL="https://enterprise.proxmox.com/debian/proxmox-archive-keyring-$SUITE.gpg"
KEYRING_SHA256=136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45

guest() {
  ssh -i "$STATE/key" -p "$SSH_PORT" -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=15 \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    root@127.0.0.1 "$@"
}

# Proxmox itself always has 10.0.2.15. QEMU's DHCP server doesn't know that once
# the address is fixed, so `start` has it give containers later ones.
boot() { # disk first-dhcp-address [extra qemu arguments]
  local disk="$1" dhcp="$2"
  shift 2
  qemu-system-x86_64 -enable-kvm -cpu host -smp "$CPUS" -m "$MEMORY" \
    -drive "file=$disk,if=virtio,cache=unsafe,discard=unmap" \
    -nic "user,model=virtio-net-pci,mac=52:54:00:00:00:01,dhcpstart=$dhcp,hostfwd=tcp:127.0.0.1:$SSH_PORT-10.0.2.15:22" \
    -display none -serial "file:$STATE/console.log" \
    -pidfile "$STATE/qemu.pid" -daemonize "$@"
}

wait_for() { # seconds command...
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    if ((SECONDS > deadline)); then
      echo "gave up waiting for: $*" >&2
      tail -n 150 "$STATE/console.log" >&2 || true
      return 1
    fi
    sleep 2
  done
}

stop() {
  local pid
  pid="$(cat "$STATE/qemu.pid" 2>/dev/null)" || return 0
  kill "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
  rm -f "$STATE/qemu.pid" "$STATE/run.qcow2"
}

build() {
  mkdir -p "$STATE"
  curl -fsSL --proto '=https' --retry 3 -o "$STATE/$IMAGE_NAME" "$IMAGE_URL/$IMAGE_NAME"
  curl -fsSL --proto '=https' --retry 3 "$IMAGE_URL/SHA512SUMS" | grep " $IMAGE_NAME\$" | (cd "$STATE" && sha512sum -c -)
  mv "$STATE/$IMAGE_NAME" "$STATE/build.qcow2"
  qemu-img resize "$STATE/build.qcow2" 32G
  rm -f "$STATE/key" "$STATE/key.pub"
  ssh-keygen -q -t ed25519 -N '' -C proxmox-vm -f "$STATE/key"

  cat >"$STATE/user-data" <<EOF
#cloud-config
hostname: pve
fqdn: pve.test
manage_etc_hosts: false
disable_root: false
ssh_authorized_keys: ["$(cat "$STATE/key.pub")"]
EOF
  cloud-localds "$STATE/seed.img" "$STATE/user-data"
  boot "$STATE/build.qcow2" 10.0.2.15 -drive "file=$STATE/seed.img,if=virtio,format=raw"
  wait_for 180 guest true
  guest cloud-init status --wait || true

  guest KEYRING_URL="$KEYRING_URL" KEYRING_SHA256="$KEYRING_SHA256" SUITE="$SUITE" bash -s <<'EOF'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
printf '127.0.0.1 localhost\n10.0.2.15 pve.test pve\n' >/etc/hosts
hostnamectl set-hostname pve

keyring=/usr/share/keyrings/proxmox-archive-keyring.gpg
curl -fsSL --proto '=https' --retry 3 -o "$keyring" "$KEYRING_URL"
echo "$KEYRING_SHA256  $keyring" | sha256sum -c -
cat >/etc/apt/sources.list.d/proxmox.sources <<EOR
Types: deb
URIs: http://download.proxmox.com/debian/pve
Suites: $SUITE
Components: pve-no-subscription
Signed-By: $keyring
EOR
# Without this grub-pc does not know which disk to write to, and fails to install.
echo "grub-pc grub-pc/install_devices multiselect /dev/vda" | debconf-set-selections
echo "linux-base linux-base/removing-running-kernel boolean false" | debconf-set-selections
apt-get update -q
apt-get full-upgrade -yq
apt-get install -yq proxmox-default-kernel
apt-get install -yq proxmox-ve postfix open-iscsi chrony
# This one needs a paid subscription and makes every later apt-get update fail.
rm -f /etc/apt/sources.list.d/pve-enterprise.* /etc/apt/sources.list.d/ceph.*
apt-get purge -yq os-prober 'linux-image-*-cloud-amd64' linux-image-cloud-amd64 || true
apt-get clean

# The same network a home Proxmox has: one bridge with the network card in it.
touch /etc/cloud/cloud-init.disabled
printf '[Match]\nMACAddress=52:54:00:00:00:01\nType=ether\n\n[Link]\nName=nic0\n' >/etc/systemd/network/10-nic0.link
rm -rf /etc/netplan /run/systemd/network
systemctl disable systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service || true
systemctl disable systemd-resolved.service || true
rm -f /etc/resolv.conf
echo 'nameserver 10.0.2.3' >/etc/resolv.conf
# Proxmox puts this file in place of ours at the next boot.
rm -f /etc/network/interfaces.new
cat >/etc/network/interfaces <<EOR
auto lo
iface lo inet loopback

iface nic0 inet manual

auto vmbr0
iface vmbr0 inet static
	address 10.0.2.15/24
	gateway 10.0.2.2
	bridge-ports nic0
	bridge-stp off
	bridge-fd 0
EOR
systemctl enable networking.service
# The boot log goes to the console, so a start that fails can be explained.
echo 'GRUB_CMDLINE_LINUX="$GRUB_CMDLINE_LINUX console=ttyS0 systemd.journald.forward_to_console=1"' \
  >/etc/default/grub.d/99-proxmox-vm.cfg
update-initramfs -u
update-grub
fstrim -a || true
sync
EOF
  guest poweroff || true
  wait_off
  qemu-img convert -c -O qcow2 "$STATE/build.qcow2" "$STATE/pve.qcow2"
  rm -f "$STATE/build.qcow2" "$STATE/seed.img" "$STATE/user-data"
  ls -lh "$STATE"
}

wait_off() {
  local pid
  # QEMU removes the file when it exits, so without it the machine is already off.
  pid="$(cat "$STATE/qemu.pid" 2>/dev/null)" || return 0
  for _ in $(seq 60); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  stop
}

start() {
  stop
  qemu-img create -q -f qcow2 -b "$STATE/pve.qcow2" -F qcow2 "$STATE/run.qcow2"
  boot "$STATE/run.qcow2" 10.0.2.30
  wait_for 180 guest timeout 20 pvesh get /nodes/pve/status
  guest pveversion
}

case "${1:-}" in
  build | start | stop) "$1" ;;
  run)
    shift
    guest "$@"
    ;;
  copy) tar -C "$2" -cf - . | guest "mkdir -p '$3' && tar -C '$3' -xf - --no-same-owner" ;;
  *)
    sed -n '2,9p' "$0"
    exit 2
    ;;
esac
