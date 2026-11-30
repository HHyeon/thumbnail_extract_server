#!/bin/bash
# Manage the thumbnail-extract-server macOS LaunchDaemon.
#
# Usage: ./service.sh <command>
#   install     install the LaunchDaemon, enable it, and start it now
#   uninstall   stop, disable, and remove the LaunchDaemon (keeps logs)
#   start       start the service now (stays enabled at boot)
#   stop        stop the service now (stays enabled at boot)
#   restart     restart the service now
#   enable      enable at boot and start now
#   disable     stop now and disable at boot
#   status      show install/enable/load/health state and recent logs
#   logs [-f]   show recent logs (optionally follow)

set -u

LABEL="com.hyeon.thumbnail-extract-server"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLIST_TEMPLATE="$SCRIPT_DIR/launchd/$LABEL.plist"
PLIST_DST="/Library/LaunchDaemons/$LABEL.plist"
TARGET="system/$LABEL"
PORT="$(sed -n "s/.*envInt('PORT', \([0-9]*\).*/\1/p" "$SCRIPT_DIR/ffmpeg-server.js" 2>/dev/null | head -1)"
PORT="${PORT:-3002}"

if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
    SERVICE_USER="$SUDO_USER"
else
    SERVICE_USER="$(id -un)"
fi
if [ "$SERVICE_USER" = "root" ]; then
    SERVICE_USER="$(stat -f %Su "$SCRIPT_DIR")"
fi

SERVICE_HOME="$(dscl . -read "/Users/$SERVICE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
[ -n "$SERVICE_HOME" ] || SERVICE_HOME="$HOME"

LOG_DIR="$SERVICE_HOME/Library/Logs/thumbnail-extract-server"
STDOUT_LOG="$LOG_DIR/service.log"
STDERR_LOG="$LOG_DIR/service.error.log"
SMB_CONFIG="$SCRIPT_DIR/smb.env"
MOUNT_POINT="$SCRIPT_DIR/drvs"

die() {
    echo "error: $*" >&2
    exit 1
}

run_root() {
    if [ "$(id -u)" -eq 0 ]; then
        "$@"
    else
        sudo "$@"
    fi
}

is_installed() {
    [ -f "$PLIST_DST" ]
}

is_loaded() {
    launchctl print "$TARGET" >/dev/null 2>&1
}

is_disabled() {
    launchctl print-disabled system 2>/dev/null | grep -F "\"$LABEL\" => true" >/dev/null 2>&1
}

require_installed() {
    is_installed || die "service is not installed; run: $0 install"
}

ensure_log_dir() {
    if [ "$(id -u)" -eq 0 ]; then
        install -d -o "$SERVICE_USER" -g staff "$LOG_DIR"
        chown "$SERVICE_USER":staff "$LOG_DIR"
        touch "$STDOUT_LOG" "$STDERR_LOG"
        chown "$SERVICE_USER":staff "$STDOUT_LOG" "$STDERR_LOG"
    else
        mkdir -p "$LOG_DIR"
        touch "$STDOUT_LOG" "$STDERR_LOG"
    fi
}

unmount_media() {
    if mount | grep -F " on $MOUNT_POINT " >/dev/null 2>&1; then
        echo "Unmounting $MOUNT_POINT..."
        /sbin/umount "$MOUNT_POINT" 2>/dev/null || \
            /sbin/umount -f "$MOUNT_POINT" 2>/dev/null || true
    fi
}

port_owner() {
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1 " (pid " $2 ")"}'
}

check_port_free() {
    local owner
    owner="$(port_owner)"
    if [ -n "$owner" ]; then
        die "port $PORT is already in use by $owner. Stop the existing console run.sh first, then retry."
    fi
}

print_usage() {
    sed -n '4,13p' "$0" | sed 's/^# \{0,1\}//'
}

cmd_install() {
    [ -f "$PLIST_TEMPLATE" ] || die "missing plist template: $PLIST_TEMPLATE"
    [ -f "$SCRIPT_DIR/run.sh" ] || die "missing run.sh"

    if is_loaded; then
        echo "Service is already loaded; reloading it."
    else
        check_port_free
    fi

    if [ ! -f "$SMB_CONFIG" ]; then
        echo "warning: $SMB_CONFIG not found; the service will fail until it is created." >&2
    elif [ "$(stat -f %Lp "$SMB_CONFIG")" != "600" ]; then
        chmod 600 "$SMB_CONFIG" 2>/dev/null || true
        echo "notice: set $SMB_CONFIG permissions to 600."
    fi

    ensure_log_dir

    local tmp
    tmp="$(mktemp "${TMPDIR:-/tmp}/$LABEL.plist.XXXXXX")" || die "cannot create temp file"
    sed \
        -e "s|__SERVICE_DIR__|$SCRIPT_DIR|g" \
        -e "s|__SERVICE_USER__|$SERVICE_USER|g" \
        -e "s|__LOG_DIR__|$LOG_DIR|g" \
        "$PLIST_TEMPLATE" > "$tmp"
    plutil -lint "$tmp" >/dev/null || {
        rm -f "$tmp"
        die "generated plist is invalid"
    }

    run_root install -o root -g wheel -m 644 "$tmp" "$PLIST_DST" || {
        rm -f "$tmp"
        die "failed to install $PLIST_DST"
    }
    rm -f "$tmp"

    if is_loaded; then
        run_root launchctl bootout "$TARGET" 2>/dev/null || true
    fi
    run_root launchctl enable "$TARGET" || die "failed to enable $TARGET"
    run_root launchctl bootstrap system "$PLIST_DST" || die "failed to bootstrap $TARGET"

    echo "Installed and started $LABEL."
    sleep 1
    cmd_status || true
}

cmd_uninstall() {
    if is_loaded; then
        run_root launchctl bootout "$TARGET" 2>/dev/null || true
        unmount_media
    fi
    run_root launchctl disable "$TARGET" 2>/dev/null || true
    if is_installed; then
        run_root rm -f "$PLIST_DST"
    fi

    if [ "${1:-}" = "--purge-logs" ]; then
        rm -f "$STDOUT_LOG" "$STDERR_LOG"
        rmdir "$LOG_DIR" 2>/dev/null || true
        echo "Uninstalled $LABEL and removed logs."
    else
        echo "Uninstalled $LABEL. Logs kept in $LOG_DIR."
    fi
}

cmd_start() {
    require_installed
    if is_disabled; then
        die "service is disabled at boot; run: $0 enable"
    fi
    if is_loaded; then
        run_root launchctl kickstart -k "$TARGET" || die "failed to restart $TARGET"
    else
        check_port_free
        run_root launchctl bootstrap system "$PLIST_DST" || die "failed to bootstrap $TARGET"
    fi
    echo "Started $LABEL."
}

cmd_stop() {
    if is_loaded; then
        run_root launchctl bootout "$TARGET" || die "failed to stop $TARGET"
        unmount_media
        echo "Stopped $LABEL. It will start again at next boot."
    else
        echo "$LABEL is not running."
    fi
}

cmd_restart() {
    require_installed
    if is_loaded; then
        run_root launchctl kickstart -k "$TARGET" || die "failed to restart $TARGET"
    else
        cmd_start
        return
    fi
    echo "Restarted $LABEL."
}

cmd_enable() {
    require_installed
    run_root launchctl enable "$TARGET" || die "failed to enable $TARGET"
    if is_loaded; then
        echo "Enabled $LABEL at boot (already running)."
        return
    fi
    check_port_free
    run_root launchctl bootstrap system "$PLIST_DST" || die "failed to start $TARGET"
    echo "Enabled $LABEL at boot and started it now."
}

cmd_disable() {
    run_root launchctl disable "$TARGET" || die "failed to disable $TARGET"
    if is_loaded; then
        run_root launchctl bootout "$TARGET" 2>/dev/null || true
        unmount_media
    fi
    echo "Disabled $LABEL at boot and stopped it."
}

cmd_status() {
    local installed="no"
    local enabled="no"
    local loaded="no"
    local running="no"

    is_installed && installed="yes"
    if is_installed; then
        enabled="no"
        ! is_disabled && enabled="yes"
    else
        enabled="n/a"
    fi
    if is_loaded; then
        loaded="yes"
    fi

    echo "Label:     $LABEL"
    echo "Installed: $installed ($PLIST_DST)"
    echo "Enabled:   $enabled"
    echo "Loaded:    $loaded"

    if is_loaded; then
        launchctl print "$TARGET" 2>/dev/null \
            | grep -E '^[[:space:]]+(state|pid|runs|last exit code|program) = ' \
            | sed 's/^[[:space:]]*/  /'
        if launchctl print "$TARGET" 2>/dev/null | grep -qE 'state = running'; then
            running="yes"
        fi
    fi

    echo "Running:   $running"

    local owner
    owner="$(port_owner)"
    echo "Port $PORT: ${owner:-not listening}"

    if mount | grep -F " on $MOUNT_POINT " >/dev/null 2>&1; then
        echo "SMB mount: mounted at $MOUNT_POINT"
    else
        echo "SMB mount: not mounted"
    fi

    if [ "$running" = "yes" ]; then
        local health
        health="$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null | head -1)"
        echo "Health:    ${health:-no response}"
    fi

    echo "Logs:      $LOG_DIR"
    if [ -f "$STDOUT_LOG" ]; then
        echo "--- service.log (last 10 lines) ---"
        tail -n 10 "$STDOUT_LOG"
    fi

    [ "$running" = "yes" ]
}

cmd_logs() {
    local follow=0
    [ "${1:-}" = "-f" ] || [ "${1:-}" = "--follow" ] && follow=1

    [ -f "$STDOUT_LOG" ] || die "no log file at $STDOUT_LOG"
    if [ "$follow" -eq 1 ]; then
        tail -n 50 -f "$STDOUT_LOG" "$STDERR_LOG"
    else
        echo "=== $STDOUT_LOG ==="
        tail -n 100 "$STDOUT_LOG"
        if [ -s "$STDERR_LOG" ]; then
            echo "=== $STDERR_LOG ==="
            tail -n 100 "$STDERR_LOG"
        fi
    fi
}

case "${1:-}" in
    install) cmd_install ;;
    uninstall) shift; cmd_uninstall "${1:-}" ;;
    start) cmd_start ;;
    stop) cmd_stop ;;
    restart) cmd_restart ;;
    enable) cmd_enable ;;
    disable) cmd_disable ;;
    status) cmd_status ;;
    logs) shift; cmd_logs "${1:-}" ;;
    help | -h | --help | "") print_usage ;;
    *) print_usage; exit 1 ;;
esac
