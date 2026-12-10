#!/usr/bin/env bash
# Installs Ubuntu packages on a GitHub runner, with apt-get install's own options:
#   sudo scripts/ci/apt-install.sh --no-install-recommends libreoffice-writer fonts-liberation
#
# Some ubuntu-26.04 runner images (20261207) list only Microsoft's repository in
# their apt sources, without Ubuntu's archive, so `apt-get install` finds none
# of Ubuntu's packages. When the first package named is missing after an update, add
# the archive for the runner's release and update again.
set -euo pipefail
probe=""
for arg in "$@"; do case "$arg" in -*) ;; *) probe="$arg"; break ;; esac; done
[ -n "$probe" ] || { echo "usage: apt-install.sh [apt-get install options] package..." >&2; exit 2; }
apt-get update
if ! apt-cache show "$probe" >/dev/null 2>&1; then
  . /etc/os-release
  echo "apt-install: $probe is not in the apt sources; adding Ubuntu's archive for ${VERSION_CODENAME}."
  case "$(dpkg --print-architecture)" in amd64 | i386) archive=http://azure.archive.ubuntu.com/ubuntu ;; *) archive=http://ports.ubuntu.com/ubuntu-ports ;; esac
  printf 'Types: deb\nURIs: %s\nSuites: %s %s-updates %s-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' \
    "$archive" "$VERSION_CODENAME" "$VERSION_CODENAME" "$VERSION_CODENAME" > /etc/apt/sources.list.d/ubuntu-archive.sources
  apt-get update
fi
apt-get install -y "$@"
