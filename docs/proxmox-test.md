# Testing on Proxmox

`.github/workflows/proxmox-test.yml` starts a clean Proxmox VE inside a GitHub
job, copies your repository into it, and runs your test script there as root.
The check passes when the script exits with 0. Everything is thrown away
afterwards.

It runs on GitHub's machines, so it is safe for pull requests from anyone.

## Use it

1. Copy `templates/workflows/proxmox-test.yml` to `.github/workflows/` and
   replace the all-zero pin with the current commit of this repository's `main`.
2. Write the script it names. The current folder is a copy of your repository.
   [`scripts/test/proxmox-container.sh`](../scripts/test/proxmox-container.sh)
   is a short example: it makes a container and visits the web server in it.

## What you get

| | |
|---|---|
| System | Newest Proxmox VE 9 from the no-subscription repository, on Debian 13 |
| Storage | `local`, a folder on a 32 GB disk; containers need `--rootfs local:<GB>` |
| Network | `vmbr0`; containers get an address with `ip=dhcp` and reach the internet |
| Size | 6 GB of memory and every core of the runner |

Making the Proxmox image takes about five minutes. It is kept for a week, so
most runs skip that.

## What it can't test

- Graphics cards and other real hardware.
- Virtual machines inside Proxmox. Containers work.
- Speed: the machine is small and shared.

## On your own machine

Any 64-bit Intel or AMD machine with Linux and KVM can run the same thing. It
needs `qemu-system-x86`, `qemu-utils` and `cloud-image-utils`. From your
repository's folder:

```sh
git clone --depth 1 https://github.com/Heretek-AI/.github ../heretek-shared
vm=../heretek-shared/.github/actions/proxmox-vm/proxmox-vm.sh

$vm build   # once, takes about five minutes
$vm start
$vm copy . /root/project
$vm run 'cd /root/project && bash tests/proxmox.sh'
$vm stop
```
