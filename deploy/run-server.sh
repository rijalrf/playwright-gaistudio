#!/usr/bin/env bash
# Launcher systemd: sumber nvm lalu jalankan server di bawah Xvfb auto-display.
set -eo pipefail

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
fi

cd "$(dirname "$(readlink -f "$0")")/.."

exec xvfb-run -a -s "-screen 0 1440x900x24" node src/server.js
