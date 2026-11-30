#!/bin/bash
# Starts the thumbnail extract server.
#
# The SMB share is mounted on demand by ffmpeg-server.js when a decode request
# arrives. This script only loads credentials and execs node, so the HTTP server
# is available even while the SMB server is powered off.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

# launchd starts jobs with a minimal PATH. Keep every tool we call explicit.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"

# Credentials live outside git (smb.env is ignored, mode 600).
SMB_CONFIG_FILE="${SMB_CONFIG_FILE:-$SCRIPT_DIR/smb.env}"
if [ -f "$SMB_CONFIG_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$SMB_CONFIG_FILE"
    set +a
fi

SMB_HOST="${SMB_HOST:-192.168.51.1}"
SMB_SHARE="${SMB_SHARE:-drvs}"
SMB_USER="${SMB_USER:-}"
SMB_PASS="${SMB_PASS:-}"
MEDIA_ROOT="${MEDIA_ROOT:-$SCRIPT_DIR/drvs}"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

if [ -z "$SMB_USER" ] || [ -z "$SMB_PASS" ]; then
    log "ERROR: SMB_USER/SMB_PASS are not set (expected in $SMB_CONFIG_FILE)"
    exit 1
fi

if [ ! -x "$NODE_BIN" ]; then
    log "ERROR: node executable not found at $NODE_BIN"
    exit 1
fi

mkdir -p "$MEDIA_ROOT" || {
    log "ERROR: cannot create mount point $MEDIA_ROOT"
    exit 1
}

# Never log SMB_PASS or SMB_URL: the URL contains the password.
export SMB_MANAGED=1
export SMB_HOST SMB_SHARE SMB_USER SMB_PASS
export MEDIA_ROOT
export EXIT_ON_NOT_FOUND=0

log "Starting ffmpeg-server.js (SMB mounts on demand)"
exec "$NODE_BIN" ffmpeg-server.js
