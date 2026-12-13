#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <binary> <archive.tar.gz>" >&2
  exit 1
fi

# Homebrew, AUR and manual installs all expect a top-level `lectic`.
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
install -m 755 "$1" "$stage/lectic"
COPYFILE_DISABLE=1 tar -czf "$2" -C "$stage" lectic
