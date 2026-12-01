'use strict';

const express = require('express');
const cors = require('cors');
const { spawn, execFile } = require('child_process');
const { createInterface } = require('node:readline');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value) || value < min || value > max) {
        console.warn(`[config] invalid ${name}=${raw}; using ${fallback}`);
        return fallback;
    }
    return value;
}

function envStr(name, fallback) {
    const raw = process.env[name];
    return raw === undefined || raw === '' ? fallback : raw;
}

const PORT = envInt('PORT', 3002, { min: 1, max: 65535 });
const BASE_DIR = path.resolve(envStr('BASE_DIR', process.cwd()));
const MEDIA_ROOT = path.resolve(envStr('MEDIA_ROOT', path.join(BASE_DIR, 'drvs')));
const MEDIA_ROOT_REAL = (() => {
    try {
        return fs.realpathSync(MEDIA_ROOT);
    } catch (_) {
        return MEDIA_ROOT;
    }
})();

function isMountPoint(target) {
    try {
        const parent = path.dirname(target);
        return parent !== target && fs.statSync(target).dev !== fs.statSync(parent).dev;
    } catch (_) {
        return false;
    }
}

const MEDIA_ROOT_IS_MOUNT = isMountPoint(MEDIA_ROOT);

// SMB is optional: when SMB_MANAGED=1 the server keeps listening even while the
// share is offline, and mounts only when a media request arrives.
const SMB_MANAGED = envStr('SMB_MANAGED', '0') === '1';
const SMB_HOST = envStr('SMB_HOST', '');
const SMB_SHARE = envStr('SMB_SHARE', 'drvs');
const SMB_USER = envStr('SMB_USER', '');
const SMB_PASS = envStr('SMB_PASS', '');
const SMB_MOUNT_BIN = envStr('SMB_MOUNT_BIN', '/sbin/mount_smbfs');
const SMB_UMOUNT_BIN = envStr('SMB_UMOUNT_BIN', '/sbin/umount');
const SMB_MOUNT_TIMEOUT_MS = envInt('SMB_MOUNT_TIMEOUT_MS', 15000, {
    min: 1000,
    max: 120000
});
const SMB_RETRY_COOLDOWN_MS = envInt('SMB_RETRY_COOLDOWN_MS', 10000, {
    min: 0,
    max: 600000
});
const SMB_FORCE_UMOUNT = envStr('SMB_FORCE_UMOUNT', '1') !== '0';
const SMB_URL = SMB_MANAGED
    ? `//${SMB_USER}:${SMB_PASS}@${SMB_HOST}/${SMB_SHARE}`
    : '';

if (SMB_MANAGED && (!SMB_HOST || !SMB_USER || !SMB_PASS)) {
    console.error(
        '[config] SMB_MANAGED=1 requires SMB_HOST, SMB_USER, and SMB_PASS'
    );
    process.exit(1);
}

const EXIT_ON_NOT_FOUND_MODE = (() => {
    const raw = envStr('EXIT_ON_NOT_FOUND', 'auto').toLowerCase();
    if (raw === '1' || raw === 'true' || raw === 'yes') return 'always';
    if (raw === '0' || raw === 'false' || raw === 'no') return 'never';
    return 'auto';
})();
const NOT_FOUND_EXIT_COOLDOWN_MS = envInt('NOT_FOUND_EXIT_COOLDOWN_MS', 30000, {
    min: 0,
    max: 3600000
});
// Legacy mode: only used when SMB is not managed by the server. With managed
// SMB the process must stay alive so later requests can trigger a remount.
const EXIT_ON_NOT_FOUND_ENABLED =
    !SMB_MANAGED &&
    (EXIT_ON_NOT_FOUND_MODE === 'always' ||
        (EXIT_ON_NOT_FOUND_MODE === 'auto' && MEDIA_ROOT_IS_MOUNT));
const NOT_FOUND_EXIT_MARKER = path.join(
    os.tmpdir(),
    `ffmpeg-thumbnail-server-${PORT}-not-found-exit`
);

const MAX_CONCURRENT = envInt('MAX_CONCURRENT', 6, { min: 1, max: 64 });
const MAX_QUEUE = envInt('MAX_QUEUE', 64, { min: 0, max: 10000 });
const REQUEST_BUDGET_MS = envInt('REQUEST_BUDGET_MS', 24000, { min: 1000, max: 120000 });
const QUEUE_WAIT_TIMEOUT_MS = envInt('QUEUE_WAIT_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
const FFMPEG_TIMEOUT_MS = envInt('FFMPEG_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
const FFMPEG_KILL_GRACE_MS = envInt('FFMPEG_KILL_GRACE_MS', 1500, { min: 100, max: 10000 });
const MAX_OUTPUT_BYTES = envInt('MAX_OUTPUT_BYTES', 20 * 1024 * 1024, { min: 64 * 1024 });
const IMAGE_PREVIEW_CONCURRENT = envInt('IMAGE_PREVIEW_CONCURRENT', 2, { min: 2, max: 4 });
const IMAGE_PREVIEW_QUEUE = 16;
const IMAGE_PREVIEW_TIMEOUT_MS = 18000;
const IMAGE_PREVIEW_MAX_PIXELS = 64 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_INPUT_BYTES = 64 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const IMAGE_PREVIEW_INPUTS = { '.jpg': 'mjpeg', '.jpeg': 'mjpeg', '.png': 'png', '.webp': 'webp' };
const DEFAULT_SEEK_SECONDS = (() => {
    const value = Number(envStr('DEFAULT_SEEK_SECONDS', '30'));
    return Number.isFinite(value) && value >= 0 ? value : 30;
})();

const OUTPUT_WIDTH = envInt('OUTPUT_WIDTH', 1280, { min: 64, max: 8192 });
const JPEG_QUALITY = envInt('JPEG_QUALITY', 2, { min: 2, max: 31 });
const FFMPEG_THREADS = envInt('FFMPEG_THREADS', 2, { min: 0, max: 64 });
const USE_HWACCEL = envStr('USE_HWACCEL', '1') !== '0';
const HWACCEL = envStr('HWACCEL', 'videotoolbox');
const SCALE_FILTER = envStr(
    'SCALE_FILTER',
    `scale=w='2*trunc(min(${OUTPUT_WIDTH},iw)/2)':h=-2`
);

const CACHE_MAX_ENTRIES = envInt('CACHE_MAX_ENTRIES', 1024, { min: 0 });
const CACHE_MAX_BYTES = envInt('CACHE_MAX_BYTES', 512 * 1024 * 1024, { min: 0 });
const CACHE_TTL_MS = envInt('CACHE_TTL_MS', 15 * 60 * 1000, { min: 0 });
const KEYFRAME_METADATA_MAX_ENTRIES = 1024;
const KEYFRAME_METADATA_TTL_MS = 15 * 60 * 1000;
const KEYFRAME_BATCH_MAX = 8;
const KEYFRAME_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const KEYFRAME_SCAN_SPAN_US = 10 * 1e6;

const STATS_INTERVAL_MS = envInt('STATS_INTERVAL_MS', 30000, { min: 0 });

// ---------------------------------------------------------------------------
// App / middleware
// ---------------------------------------------------------------------------

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// ---------------------------------------------------------------------------
// Errors and stats
// ---------------------------------------------------------------------------

class HttpError extends Error {
    constructor(status, message, code = 'decode_error') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const ABORT_CLIENT = 'client-abort';
const ABORT_QUEUE_TIMEOUT = 'queue-timeout';
const ABORT_REQUEST_TIMEOUT = 'request-timeout';

const stats = {
    requests: 0,
    completed: 0,
    cacheHits: 0,
    dedupShares: 0,
    queueRejects: 0,
    queueTimeouts: 0,
    requestTimeouts: 0,
    clientAborts: 0,
    ffmpegRuns: 0,
    ffmpegTimeouts: 0,
    noFrame: 0,
    errors: 0
};

// ---------------------------------------------------------------------------
// SMB mount management (request-triggered, no background retry loop)
// ---------------------------------------------------------------------------

const smbStats = {
    mountAttempts: 0,
    mountSuccesses: 0,
    mountFailures: 0,
    remounts: 0,
    unmountFailures: 0,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    lastFailureAt: 0,
    lastError: null
};

let mountOperation = null;

function redactSecrets(value) {
    let text = String(value == null ? '' : value);
    if (SMB_PASS) text = text.split(SMB_PASS).join('***');
    // Redact any remaining URL-style credentials.
    text = text.replace(/\/\/[^\s/@:]+:[^\s/@]*@/g, '//***:***@');
    return text;
}

function mediaIsMounted() {
    return isMountPoint(MEDIA_ROOT);
}

function runCommand(command, args, timeoutMs) {
    return new Promise((resolve) => {
        execFile(
            command,
            args,
            {
                timeout: timeoutMs,
                killSignal: 'SIGKILL',
                maxBuffer: 64 * 1024
            },
            (error, stdout, stderr) => {
                resolve({
                    ok: !error,
                    error,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || '')
                });
            }
        );
    });
}

function commandErrorText(result) {
    const stderr = String(result.stderr || '').trim();
    if (stderr) return redactSecrets(stderr).replace(/\s+/g, ' ').slice(0, 500);
    if (result.error && result.error.killed) {
        return `command timed out after ${SMB_MOUNT_TIMEOUT_MS}ms`;
    }
    const message =
        (result.error && result.error.message) || 'command failed';
    return redactSecrets(message).replace(/\s+/g, ' ').slice(0, 500);
}

function mountCooldownRemaining() {
    if (SMB_RETRY_COOLDOWN_MS <= 0 || smbStats.lastFailureAt === 0) return 0;
    const elapsed = Date.now() - smbStats.lastFailureAt;
    return Math.max(0, SMB_RETRY_COOLDOWN_MS - elapsed);
}

function trackMountOperation(fn) {
    const operation = Promise.resolve().then(fn);
    mountOperation = operation;
    operation.then(
        () => {
            if (mountOperation === operation) mountOperation = null;
        },
        () => {
            if (mountOperation === operation) mountOperation = null;
        }
    );
    return operation;
}

async function mountMediaNow() {
    const startedAt = Date.now();
    smbStats.mountAttempts++;
    smbStats.lastAttemptAt = startedAt;

    try {
        fs.mkdirSync(MEDIA_ROOT, { recursive: true });
    } catch (error) {
        smbStats.mountFailures++;
        smbStats.lastFailureAt = Date.now();
        smbStats.lastError = redactSecrets(error.message).slice(0, 500);
        console.log(
            `SMB_MOUNT_ERR point="${MEDIA_ROOT}" error="${smbStats.lastError}"`
        );
        throw new HttpError(503, 'SMB media share is unavailable', 'smb_unavailable');
    }

    console.log(`SMB_MOUNT_START point="${MEDIA_ROOT}"`);
    const result = await runCommand(
        SMB_MOUNT_BIN,
        ['-N', SMB_URL, MEDIA_ROOT],
        SMB_MOUNT_TIMEOUT_MS
    );

    if (!result.ok || !mediaIsMounted()) {
        const reason = !result.ok
            ? commandErrorText(result)
            : 'mount command succeeded but the mount point is not a filesystem mount';
        smbStats.mountFailures++;
        smbStats.lastFailureAt = Date.now();
        smbStats.lastError = reason;
        console.log(`SMB_MOUNT_ERR point="${MEDIA_ROOT}" error="${reason}"`);
        throw new HttpError(503, 'SMB media share is unavailable', 'smb_unavailable');
    }

    smbStats.mountSuccesses++;
    smbStats.lastSuccessAt = Date.now();
    smbStats.lastFailureAt = 0;
    smbStats.lastError = null;
    console.log(
        `SMB_MOUNT_OK point="${MEDIA_ROOT}" duration=${Date.now() - startedAt}ms`
    );
}

async function unmountMediaNow() {
    if (!mediaIsMounted()) return true;

    console.log(`SMB_UMOUNT_START point="${MEDIA_ROOT}"`);
    let result = await runCommand(
        SMB_UMOUNT_BIN,
        [MEDIA_ROOT],
        SMB_MOUNT_TIMEOUT_MS
    );

    if (!result.ok && SMB_FORCE_UMOUNT) {
        console.log(
            `SMB_UMOUNT_RETRY point="${MEDIA_ROOT}" force=true ` +
            `error="${commandErrorText(result)}"`
        );
        result = await runCommand(
            SMB_UMOUNT_BIN,
            ['-f', MEDIA_ROOT],
            SMB_MOUNT_TIMEOUT_MS
        );
    }

    if (!result.ok || mediaIsMounted()) {
        const reason = !result.ok
            ? commandErrorText(result)
            : 'mount point is still mounted after umount';
        smbStats.lastError = reason;
        console.log(`SMB_UMOUNT_ERR point="${MEDIA_ROOT}" error="${reason}"`);
        return false;
    }

    console.log(`SMB_UMOUNT_OK point="${MEDIA_ROOT}"`);
    return true;
}

function ensureMediaMounted() {
    if (!SMB_MANAGED) return Promise.resolve();
    if (mediaIsMounted()) return Promise.resolve();

    if (mountOperation) {
        return mountOperation.then(() => {
            if (!mediaIsMounted()) {
                throw new HttpError(
                    503,
                    'SMB media share is unavailable',
                    'smb_unavailable'
                );
            }
        });
    }

    const remaining = mountCooldownRemaining();
    if (remaining > 0) {
        return Promise.reject(
            new HttpError(
                503,
                `SMB media share is unavailable; retrying in ${Math.ceil(remaining / 1000)}s`,
                'smb_cooldown'
            )
        );
    }

    return trackMountOperation(mountMediaNow);
}

async function remountMedia(reason) {
    if (!SMB_MANAGED) return false;

    if (mountOperation) {
        try {
            await mountOperation;
        } catch (_) {
            return false;
        }
        return mediaIsMounted();
    }

    const now = Date.now();
    if (
        smbStats.lastSuccessAt > 0 &&
        now - smbStats.lastSuccessAt < SMB_RETRY_COOLDOWN_MS
    ) {
        console.log(
            `SMB_REMOUNT_SKIP reason=${reason} ` +
            `sinceMount=${now - smbStats.lastSuccessAt}ms ` +
            `cooldown=${SMB_RETRY_COOLDOWN_MS}ms`
        );
        return false;
    }

    const remaining = mountCooldownRemaining();
    if (remaining > 0) {
        console.log(
            `SMB_REMOUNT_SKIP reason=${reason} ` +
            `failureCooldown=${Math.ceil(remaining / 1000)}s`
        );
        return false;
    }

    smbStats.remounts++;
    console.log(`SMB_REMOUNT_START reason=${reason}`);

    const operation = trackMountOperation(async () => {
        const unmounted = await unmountMediaNow();
        if (!unmounted) {
            smbStats.unmountFailures++;
            return false;
        }
        await mountMediaNow();
        return true;
    });

    try {
        const ok = await operation;
        console.log(
            ok
                ? `SMB_REMOUNT_OK reason=${reason}`
                : `SMB_REMOUNT_FAILED reason=${reason}`
        );
        return ok;
    } catch (error) {
        console.log(
            `SMB_REMOUNT_ERR reason=${reason} error="${redactSecrets(error.message)}"`
        );
        return false;
    }
}

function isSmbRelatedFailure(outcome) {
    if (!SMB_MANAGED || !outcome || outcome.ok || outcome.cancelled) return false;
    if (outcome.code === 'ffmpeg_timeout') return false;

    const text = `${outcome.error || ''}\n${outcome.stderrTail || ''}`;
    return /no such file|not found|input\/output error|stale file handle|i\/o error|connection reset|broken pipe|operation timed out/i.test(
        text
    );
}

function smbSnapshot() {
    return {
        managed: SMB_MANAGED,
        mountPoint: MEDIA_ROOT,
        mounted: SMB_MANAGED ? mediaIsMounted() : MEDIA_ROOT_IS_MOUNT,
        operationInProgress: Boolean(mountOperation),
        retryCooldownMs: SMB_RETRY_COOLDOWN_MS,
        mountTimeoutMs: SMB_MOUNT_TIMEOUT_MS,
        attempts: smbStats.mountAttempts,
        successes: smbStats.mountSuccesses,
        failures: smbStats.mountFailures,
        remounts: smbStats.remounts,
        unmountFailures: smbStats.unmountFailures,
        lastAttemptAt: smbStats.lastAttemptAt,
        lastSuccessAt: smbStats.lastSuccessAt,
        lastFailureAt: smbStats.lastFailureAt,
        lastError: smbStats.lastError
    };
}

// ---------------------------------------------------------------------------
// Cache (in-memory LRU, keyed by real path + mtime + size + seek + options)
// ---------------------------------------------------------------------------

const cache = new Map();
let cacheBytes = 0;

function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (CACHE_TTL_MS > 0 && Date.now() - entry.lastAccess > CACHE_TTL_MS) {
        cache.delete(key);
        cacheBytes -= entry.bytes;
        return null;
    }
    // Refresh LRU position.
    cache.delete(key);
    entry.lastAccess = Date.now();
    cache.set(key, entry);
    stats.cacheHits++;
    return entry;
}

function cacheSet(key, dataUri, keyframeTime) {
    if (CACHE_MAX_ENTRIES <= 0 || CACHE_MAX_BYTES <= 0) return;
    const bytes = Buffer.byteLength(dataUri);
    if (bytes > CACHE_MAX_BYTES) return;

    const existing = cache.get(key);
    if (existing) {
        cache.delete(key);
        cacheBytes -= existing.bytes;
    }

    while (
        cache.size >= CACHE_MAX_ENTRIES ||
        cacheBytes + bytes > CACHE_MAX_BYTES
    ) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = cache.get(oldestKey);
        cache.delete(oldestKey);
        cacheBytes -= evicted.bytes;
    }

    cache.set(key, { dataUri, keyframeTime, bytes, lastAccess: Date.now() });
    cacheBytes += bytes;
}

// ---------------------------------------------------------------------------
// Path handling
// ---------------------------------------------------------------------------

function canExitOnNotFound() {
    if (!EXIT_ON_NOT_FOUND_ENABLED) return false;
    if (NOT_FOUND_EXIT_COOLDOWN_MS <= 0) return true;
    try {
        const marker = fs.statSync(NOT_FOUND_EXIT_MARKER);
        return Date.now() - marker.mtimeMs >= NOT_FOUND_EXIT_COOLDOWN_MS;
    } catch (_) {
        return true;
    }
}

function recordNotFoundExit() {
    try {
        fs.writeFileSync(NOT_FOUND_EXIT_MARKER, String(Date.now()));
    } catch (_) {}
}

function isInside(root, target) {
    const relative = path.relative(root, target);
    return (
        relative === '' ||
        (!relative.startsWith(`..${path.sep}`) &&
            relative !== '..' &&
            !path.isAbsolute(relative))
    );
}

function pathCandidates(raw) {
    const candidates = [raw];
    if (raw.includes('%')) {
        try {
            const decoded = decodeURIComponent(raw);
            if (decoded !== raw) candidates.push(decoded);
        } catch (_) {
            // Keep the raw path; it may contain a literal '%'.
        }
    }
    return candidates.filter((candidate) => !candidate.includes('\0'));
}

async function resolveMediaPath(raw, { imagePreview = false } = {}) {
    let sawForbidden = false;

    for (const candidate of imagePreview ? [raw] : pathCandidates(raw)) {
        const absolute = path.isAbsolute(candidate)
            ? path.normalize(candidate)
            : path.resolve(BASE_DIR, candidate);

        if (!isInside(MEDIA_ROOT, absolute)) {
            sawForbidden = true;
            continue;
        }

        let stat;
        try {
            stat = await fsp.stat(absolute);
        } catch (error) {
            if (error.code === 'EACCES' || error.code === 'EPERM') {
                sawForbidden = true;
            }
            continue;
        }

        if (!stat.isFile()) continue;

        let realPath = absolute;
        try {
            realPath = await fsp.realpath(absolute);
        } catch (_) {
            if (imagePreview) continue;
            // Fall back to the lexically resolved path.
        }

        if (!isInside(MEDIA_ROOT_REAL, realPath)) {
            sawForbidden = true;
            continue;
        }

        if (stat.size === 0) {
            throw new HttpError(422, 'Empty media file', 'empty_file');
        }

        return {
            fsPath: realPath,
            mtimeMs: stat.mtimeMs,
            size: stat.size
        };
    }

    if (sawForbidden) {
        throw new HttpError(403, 'Path is outside the allowed media root', 'forbidden_path');
    }
    throw new HttpError(404, imagePreview ? 'Image not found' : 'Video not found', 'not_found');
}

function buildCacheKey(pathInfo, seekKey, keyframe) {
    const hash = crypto.createHash('sha256');
    hash.update(pathInfo.fsPath);
    hash.update('\0');
    hash.update(String(pathInfo.mtimeMs));
    hash.update('\0');
    hash.update(String(pathInfo.size));
    hash.update('\0');
    hash.update(seekKey);
    hash.update('\0');
    hash.update(SCALE_FILTER);
    hash.update('\0');
    hash.update(String(JPEG_QUALITY));
    hash.update('\0');
    hash.update(USE_HWACCEL ? HWACCEL : 'none');
    if (keyframe) hash.update('\0keyframe');
    return hash.digest('hex');
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

const waitQueue = [];
let activeCount = 0;

class Job {
    constructor(key, meta) {
        this.key = key;
        this.meta = meta;
        this.state = 'queued';
        this.createdAt = Date.now();
        this.startedAt = 0;
        this.subscribers = new Set();
        this.child = null;
        this.killTimer = null;
        this.killRequested = false;
        this.result = null;
        this.error = null;
    }

    subscribe(subscriber) {
        if (this.state === 'done') {
            subscriber.settle(this.result);
            return;
        }
        if (this.state === 'cancelled') {
            subscriber.fail(new HttpError(499, 'Cancelled', ABORT_CLIENT));
            return;
        }
        this.subscribers.add(subscriber);
    }

    unsubscribe(subscriber) {
        this.subscribers.delete(subscriber);
        if (this.subscribers.size === 0) this.cancel('no-subscribers');
    }

    settle(result) {
        if (this.state !== 'running') return;
        this.state = 'done';
        this.result = result;
        const subscribers = [...this.subscribers];
        this.subscribers.clear();
        for (const subscriber of subscribers) subscriber.settle(result);
        this.cleanup();
    }

    fail(error) {
        if (this.state !== 'running') return;
        this.state = 'done';
        this.error = error;
        const subscribers = [...this.subscribers];
        this.subscribers.clear();
        for (const subscriber of subscribers) subscriber.fail(error);
        this.cleanup();
    }

    cancel(reason) {
        if (this.state === 'done' || this.state === 'cancelled') return;
        const wasQueued = this.state === 'queued';
        this.state = 'cancelled';
        this.cancelReason = reason;

        if (inflightMap.get(this.key) === this) inflightMap.delete(this.key);

        if (wasQueued) {
            removeFromQueue(this);
        } else {
            this.killProcess();
        }
    }

    killProcess() {
        if (this.killRequested || !this.child) return;
        this.killRequested = true;
        killProcessTree(this.child, 'SIGTERM');
        this.killTimer = setTimeout(() => {
            killProcessTree(this.child, 'SIGKILL');
        }, FFMPEG_KILL_GRACE_MS);
        if (this.killTimer.unref) this.killTimer.unref();
    }

    clearKillTimer() {
        if (this.killTimer) {
            clearTimeout(this.killTimer);
            this.killTimer = null;
        }
    }

    cleanup() {
        if (inflightMap.get(this.key) === this) inflightMap.delete(this.key);
        this.clearKillTimer();
    }
}

function killProcessTree(child, signal) {
    if (!child || !child.pid) return;
    if (process.platform !== 'win32') {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch (error) {
            if (error.code === 'ESRCH') return;
            // Fall back to killing the direct child only.
        }
    }
    try {
        child.kill(signal);
    } catch (_) {
        // Process already gone.
    }
}

function removeFromQueue(job) {
    const index = waitQueue.indexOf(job);
    if (index >= 0) waitQueue.splice(index, 1);
}

function drainQueue() {
    while (activeCount < MAX_CONCURRENT && waitQueue.length > 0) {
        const job = waitQueue.shift();
        if (job.state !== 'queued') continue;
        startJob(job);
    }
}

function startJob(job) {
    activeCount++;
    job.state = 'running';
    job.startedAt = Date.now();
    const queueWaitMs = job.startedAt - job.createdAt;

    console.log(
        `DECODE_START path="${job.meta.logPath}" seek=${job.meta.seekKey}s wait=${queueWaitMs}ms ` +
        `active=${activeCount} queued=${waitQueue.length}`
    );

    (job.meta.keyframe ? runKeyframeDecode(job) : runFfmpeg(job))
        .then((outcome) => {
            if (job.state === 'cancelled') return;

            if (outcome.ok) {
                const result = outcome.batch || { success: true, base64: outcome.base64 };
                if (!outcome.batch) {
                    if (job.meta.keyframe) result.keyframeTime = outcome.keyframeTime;
                    cacheSet(job.key, result.base64, result.keyframeTime);
                }
                job.settle(result);
                stats.completed++;
                console.log(
                    `DECODE_OK path="${job.meta.logPath}" seek=${job.meta.seekKey}s ` +
                    (outcome.batch ? `batch=${result.results.length} frames=${result.frames.length} ` +
                        `failed=${result.results.filter((item) => item.status).length} `
                        : job.meta.keyframe ? `keyframe=${result.keyframeTime}s ` : '') +
                    `decode=${Date.now() - job.startedAt}ms bytes=${outcome.bytes} ` +
                    `active=${activeCount} queued=${waitQueue.length}`
                );
            } else {
                const status = outcome.status || 500;
                if (status === 504) stats.ffmpegTimeouts++;
                if (status === 422) stats.noFrame++;
                job.fail(new HttpError(status, outcome.error, outcome.code));
                stats.errors++;
                console.log(
                    `DECODE_ERR path="${job.meta.logPath}" seek=${job.meta.seekKey}s ` +
                    `status=${status} error="${outcome.error}" ` +
                    (outcome.stderrTail ? `stderr="${outcome.stderrTail.replace(/\s+/g, ' ').slice(0, 500)}"` : '')
                );
                if (isSmbRelatedFailure(outcome)) {
                    // Do not fail the current request twice; just reconnect so a
                    // later request can succeed. No periodic retry is started.
                    remountMedia('decode-error').catch(() => {});
                }
            }
        })
        .catch((error) => {
            if (job.state === 'cancelled') return;
            if (error.code === 'ffmpeg_timeout') stats.ffmpegTimeouts++;
            stats.errors++;
            job.fail(
                error instanceof HttpError
                    ? error
                    : new HttpError(500, error.message || 'Decode failed', 'decode_error')
            );
            console.log(`DECODE_ERR path="${job.meta.logPath}" error="${error.message}"`);
        })
        .finally(() => {
            activeCount--;
            job.child = null;
            job.clearKillTimer();
            drainQueue();
        });
}

// ---------------------------------------------------------------------------
// FFmpeg
// ---------------------------------------------------------------------------

function buildFfmpegArgs(meta, keyframe) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];

    if (USE_HWACCEL && HWACCEL) args.push('-hwaccel', HWACCEL);

    // Input seeking keeps the current fast behavior. Modern FFmpeg decodes
    // forward from the previous keyframe and discards frames up to the exact
    // requested timestamp, so bookmark times are not rounded by this server.
    if (!keyframe) {
        args.push('-ss', meta.seekKey);
    } else {
        args.push('-protocol_whitelist', 'file', '-copyts');
        if (!keyframe.keepReferenceFrames) args.push('-skip_frame', 'nokey');
        if (!keyframe.fromStart) {
            args.push('-seek_timestamp', '1', '-noaccurate_seek', '-ss', String((keyframe.us + 1) / 1e6));
        }
    }
    args.push('-i', meta.fsPath);
    if (keyframe) args.push('-map', '0:V:0', '-fps_mode', 'passthrough');
    args.push('-an');
    args.push('-frames:v', '1');
    args.push('-q:v', String(JPEG_QUALITY));
    // Some HEVC decoders emit a later PTS before the selected keyframe.
    // Match that PTS without ending the filter early, and convert to JPEG range.
    const filter = keyframe
        ? `select=eq(pts\\,${keyframe.pts}),${SCALE_FILTER},format=yuvj420p`
        : SCALE_FILTER;
    args.push('-vf', filter);
    if (FFMPEG_THREADS > 0) args.push('-threads', String(FFMPEG_THREADS));
    args.push('-f', 'image2pipe');
    args.push('-');

    return args;
}

function runFfmpeg(job, keyframe, timeoutMs = FFMPEG_TIMEOUT_MS) {
    return new Promise((resolve) => {
        const args = buildFfmpegArgs(job.meta, keyframe);

        let child;
        try {
            child = spawn('ffmpeg', args, {
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32'
            });
        } catch (error) {
            resolve({ ok: false, status: 500, error: `ffmpeg spawn failed: ${error.message}` });
            return;
        }

        stats.ffmpegRuns++;
        job.child = child;

        const chunks = [];
        let bytes = 0;
        let finished = false;
        let timedOut = false;
        let outputTooLarge = false;
        let stderrTail = '';

        child.stderr.on('data', (data) => {
            if (stderrTail.length < 4096) {
                stderrTail = (stderrTail + data.toString()).slice(0, 4096);
            }
        });

        const timeout = setTimeout(() => {
            if (finished) return;
            timedOut = true;
            job.killProcess();
        }, timeoutMs);
        if (timeout.unref) timeout.unref();

        child.stdout.on('data', (data) => {
            bytes += data.length;
            if (bytes > MAX_OUTPUT_BYTES) {
                if (!outputTooLarge) {
                    outputTooLarge = true;
                    job.killProcess();
                }
                return;
            }
            chunks.push(data);
        });

        child.on('error', (error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            job.clearKillTimer();
            resolve({
                ok: false,
                status: 500,
                error: `ffmpeg spawn failed: ${error.message}`,
                stderrTail
            });
        });

        child.on('close', (code, signal) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            job.clearKillTimer();

            if (job.state === 'cancelled') {
                resolve({ ok: false, cancelled: true });
                return;
            }

            if (timedOut) {
                resolve({
                    ok: false,
                    status: 504,
                    error: `FFmpeg timed out after ${timeoutMs}ms`,
                    code: 'ffmpeg_timeout',
                    stderrTail
                });
                return;
            }

            if (outputTooLarge) {
                resolve({
                    ok: false,
                    status: 500,
                    error: 'Decoded image exceeded the size limit',
                    stderrTail
                });
                return;
            }

            if (code === 0) {
                const buffer = Buffer.concat(chunks);
                if (buffer.length === 0) {
                    resolve({
                        ok: false,
                        status: 422,
                        error: 'No frame at requested seek time',
                        code: 'no_frame',
                        stderrTail
                    });
                    return;
                }
                resolve({
                    ok: true,
                    base64: `data:image/jpeg;base64,${buffer.toString('base64')}`,
                    bytes: buffer.length,
                    stderrTail
                });
                return;
            }

            resolve({
                ok: false,
                status: 422,
                error: `Could not decode a frame (ffmpeg exit ${code}${signal ? `, ${signal}` : ''})`,
                code: 'decode_failed',
                stderrTail
            });
        });
    });
}

function probeKeyframes(job, args, deadline, onLine) {
    return new Promise((resolve, reject) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            reject(new HttpError(504, 'Keyframe extraction timed out', 'ffmpeg_timeout'));
            return;
        }
        const child = spawn('ffprobe', [
            '-v', 'error', '-protocol_whitelist', 'file', ...args,
            '-of', 'compact=p=0:nk=0', job.meta.fsPath
        ], { stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
        job.child = child;
        const lines = createInterface({ input: child.stdout });
        let stopped = false;
        let timedOut = false;
        let spawnError;
        const timer = setTimeout(() => {
            timedOut = true;
            job.killProcess();
        }, remaining);
        timer.unref();
        lines.on('line', (line) => {
            if (job.state === 'running' && !stopped && !timedOut && onLine(line)) {
                stopped = true;
                job.killProcess();
            }
        });
        child.on('error', (error) => { spawnError = error; });
        child.on('close', (code) => {
            clearTimeout(timer);
            lines.close();
            job.clearKillTimer();
            job.child = null;
            job.killRequested = false;
            if (job.state === 'cancelled') return resolve(false);
            if (timedOut) return reject(new HttpError(504, 'Keyframe extraction timed out', 'ffmpeg_timeout'));
            if (spawnError) return reject(new HttpError(500, 'Could not run ffprobe'));
            resolve(stopped || code === 0);
        });
    });
}

const keyframeMetadataCache = new Map();
const keyframeMetadataProbes = new Map();

async function readKeyframeMetadata(job, deadline) {
    const key = job.meta.mediaVersion;
    const cached = keyframeMetadataCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        keyframeMetadataCache.delete(key);
        keyframeMetadataCache.set(key, cached);
        return cached;
    }
    keyframeMetadataCache.delete(key);

    const pending = keyframeMetadataProbes.get(key);
    if (pending) {
        // The owner can disconnect while other jobs still need the metadata.
        const shared = await pending.catch(() => null);
        if (shared || job.state === 'cancelled') return shared;
        return readKeyframeMetadata(job, deadline);
    }

    const metadata = { originUs: 0, codec: undefined, expiresAt: 0 };
    const probe = probeKeyframes(job, [
        '-select_streams', 'V:0', '-show_entries', 'format=start_time:stream=codec_name'
    ], deadline, (line) => {
        const match = /^start_time=(-?\d+(?:\.\d+)?)$/.exec(line);
        if (match) metadata.originUs = Math.round(Number(match[1]) * 1e6);
        if (line.startsWith('codec_name=')) metadata.codec = line.slice('codec_name='.length);
    }).then((readable) => {
        if (!readable || job.state === 'cancelled') return null;
        metadata.expiresAt = Date.now() + KEYFRAME_METADATA_TTL_MS;
        keyframeMetadataCache.set(key, metadata);
        if (keyframeMetadataCache.size > KEYFRAME_METADATA_MAX_ENTRIES) {
            keyframeMetadataCache.delete(keyframeMetadataCache.keys().next().value);
        }
        return metadata;
    }).finally(() => keyframeMetadataProbes.delete(key));
    keyframeMetadataProbes.set(key, probe);
    return probe;
}

async function selectKeyframes(job, targets, originUs, deadline) {
    const first = targets[0];
    async function scan(seekArgs, checkPreceding) {
        const frames = [];
        let previous;
        let retry = false;
        const readable = await probeKeyframes(job, [
            '-select_streams', 'V:0', ...seekArgs, '-show_entries', 'packet=pts,pts_time,flags'
        ], deadline, (line) => {
            if (!line.includes('|flags=K')) return false;
            const fields = Object.fromEntries(line.split('|').map((field) => field.split('=')));
            if (fields.flags.includes('D')) return false;
            const pts = Number(fields.pts);
            const us = Math.round(Number(fields.pts_time) * 1e6);
            if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(us) || us < originUs) return false;
            if (checkPreceding && !previous && us > first) {
                retry = true;
                return true;
            }

            const frame = { pts, us };
            while (frames.length < targets.length && targets[frames.length] <= us) {
                const target = targets[frames.length];
                frames.push(previous && target - previous.us <= us - target ? previous : frame);
            }
            if (!previous || us > previous.us) previous = frame;
            return frames.length === targets.length;
        });
        if (!readable) return null;
        while (frames.length < targets.length) frames.push(previous);
        return retry ? null : frames;
    }

    if (first > originUs) {
        const frames = await scan(['-read_intervals', `${first / 1e6}%`], true);
        if (frames?.[0] || job.state === 'cancelled') return frames;
    }
    return scan([], false);
}

async function renderKeyframe(job, frame, { originUs, codec }, deadline) {
    if (!frame) return { ok: false, status: 422, error: 'No usable keyframe found', code: 'no_frame' };
    let remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, status: 504, error: 'Keyframe extraction timed out', code: 'ffmpeg_timeout' };
    frame.fromStart = frame.us === originUs;
    // HEVC key packets can need reference frames before the decoder emits the PTS.
    frame.keepReferenceFrames = codec === 'hevc';
    let outcome = await runFfmpeg(job, frame, remaining);
    remaining = deadline - Date.now();
    if (outcome.code === 'no_frame' && !frame.keepReferenceFrames && job.state === 'running' && remaining > 0) {
        // A key packet may need reference frames to yield the selected PTS.
        outcome = await runFfmpeg(job, { ...frame, keepReferenceFrames: true }, remaining);
        remaining = deadline - Date.now();
    }
    if (outcome.code === 'no_frame' && !frame.fromStart && job.state === 'running' && remaining > 0) {
        // For a demuxer with an imprecise seek index, require the same PTS
        // while reading from the start rather than returning a different frame.
        outcome = await runFfmpeg(job, { ...frame, fromStart: true, keepReferenceFrames: true }, remaining);
    }
    if (outcome.ok) outcome.keyframeTime = (frame.us - originUs) / 1e6;
    return outcome;
}

async function runKeyframeDecode(job) {
    const deadline = Date.now() + FFMPEG_TIMEOUT_MS;
    const metadata = await readKeyframeMetadata(job, deadline);
    if (job.state === 'cancelled') return { ok: false, cancelled: true };
    if (!metadata) return { ok: false, status: 422, error: 'Could not read video timestamps' };

    const { originUs } = metadata;
    if (!job.meta.seekTimes) {
        const target = originUs + Math.round(Number(job.meta.seekKey) * 1e6);
        const selected = await selectKeyframes(job, [target], originUs, deadline);
        if (job.state === 'cancelled') return { ok: false, cancelled: true };
        return renderKeyframe(job, selected?.[0], metadata, deadline);
    }

    const targets = job.meta.seekTimes.map((seekTime, index) => ({
        index, seekTime, us: originUs + Math.round(seekTime * 1e6)
    })).sort((a, b) => a.us - b.us);
    const results = new Array(targets.length);
    const frames = [];
    const rendered = new Map();
    let bytes = 0;
    for (let start = 0; start < targets.length;) {
        let end = start + 1;
        while (end < targets.length && targets[end].us - targets[start].us <= KEYFRAME_SCAN_SPAN_US) end++;
        const group = targets.slice(start, end);
        let selected;
        try {
            selected = await selectKeyframes(job, group.map((target) => target.us), originUs, deadline);
        } catch (error) {
            if (error.code !== 'ffmpeg_timeout') throw error;
            for (const { index, seekTime } of targets.slice(start)) {
                results[index] = { seekTime, status: 504, error: error.message };
            }
            break;
        }
        for (const [i, { index, seekTime }] of group.entries()) {
            if (job.state === 'cancelled') return { ok: false, cancelled: true };
            const frame = selected?.[i];
            let outcome = frame && rendered.get(frame.pts);
            if (!outcome) {
                outcome = await renderKeyframe(job, frame, metadata, deadline);
                if (outcome.ok && bytes + outcome.bytes > KEYFRAME_BATCH_MAX_BYTES) {
                    outcome = { ok: false, status: 500, error: 'Batch image output exceeded the size limit' };
                }
                if (frame) rendered.set(frame.pts, outcome);
                if (outcome.ok) {
                    bytes += outcome.bytes;
                    frames.push({ keyframeTime: outcome.keyframeTime, base64: outcome.base64 });
                }
            }
            results[index] = outcome.ok
                ? { seekTime, keyframeTime: outcome.keyframeTime }
                : { seekTime, status: outcome.status, error: outcome.error };
        }
        start = end;
    }
    return { ok: true, bytes, batch: { success: true, results, frames } };
}

// ---------------------------------------------------------------------------
// In-flight deduplication
// ---------------------------------------------------------------------------

const inflightMap = new Map();

function makeSubscriber(signal, job) {
    return new Promise((resolve, reject) => {
        const subscriber = {
            done: false,
            settle(result) {
                if (this.done) return;
                this.done = true;
                signal.removeEventListener('abort', onAbort);
                resolve(result);
            },
            fail(error) {
                if (this.done) return;
                this.done = true;
                signal.removeEventListener('abort', onAbort);
                reject(error);
            }
        };

        const onAbort = () => {
            if (subscriber.done) return;
            subscriber.done = true;
            signal.removeEventListener('abort', onAbort);
            const reason =
                signal.reason instanceof HttpError
                    ? signal.reason
                    : new HttpError(499, 'Cancelled', ABORT_CLIENT);
            reject(reason);
            job.unsubscribe(subscriber);
        };

        if (signal.aborted) {
            onAbort();
            return;
        }

        signal.addEventListener('abort', onAbort, { once: true });
        job.subscribe(subscriber);
    });
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.post('/decode', (req, res) => handleDecode(req, res, false));
app.post('/decode-keyframe', (req, res) => handleDecode(req, res, true));
app.post('/decode-keyframes', (req, res) => handleDecode(req, res, true, true));

function isValidKeyframeTime(time) {
    return typeof time === 'number' && time >= 0 && Number.isSafeInteger(Math.round(time * 1e6));
}

async function handleDecode(req, res, keyframe, batch = false) {
    stats.requests++;
    const requestId = crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    const startedAt = Date.now();

    let { videoPath, seekTime, seekTimes } = req.body || {};

    if (typeof videoPath !== 'string' || videoPath.length === 0) {
        return res.status(400).json({ error: 'Missing videoPath' });
    }
    if (videoPath.length > 4096 || videoPath.includes('\0')) {
        return res.status(400).json({ error: 'Invalid videoPath' });
    }

    let seekKey;
    if (batch) {
        if (!Array.isArray(seekTimes) || !seekTimes.length || seekTimes.length > KEYFRAME_BATCH_MAX ||
            !seekTimes.every(isValidKeyframeTime)) {
            return res.status(400).json({ success: false, error: `seekTimes must contain 1 to ${KEYFRAME_BATCH_MAX} valid times` });
        }
        seekKey = `batch:${seekTimes.join(',')}`;
    } else {
        if (seekTime === undefined || seekTime === null) {
            if (keyframe) return res.status(400).json({ error: 'Missing seekTime' });
            seekTime = DEFAULT_SEEK_SECONDS;
        }
        if (keyframe && !isValidKeyframeTime(seekTime)) {
            return res.status(400).json({ error: 'Invalid seekTime' });
        }
        seekTime = Number(seekTime);
        if (!Number.isFinite(seekTime) || seekTime < 0) {
            return res.status(400).json({ error: 'Invalid seekTime' });
        }
        seekKey = String(seekTime);
    }

    let pathInfo = null;
    let resolveError = null;

    try {
        // Request-triggered mount: the HTTP server stays up while SMB is off.
        await ensureMediaMounted();
        pathInfo = await resolveMediaPath(videoPath);
    } catch (error) {
        resolveError = error;
    }

    // A missing file usually means the SMB share was rebooted or went stale.
    // Reconnect once and retry the path lookup; no background timer is used.
    if (
        !pathInfo &&
        SMB_MANAGED &&
        resolveError instanceof HttpError &&
        resolveError.status === 404
    ) {
        const remounted = await remountMedia('not-found');
        if (remounted) {
            try {
                pathInfo = await resolveMediaPath(videoPath);
                resolveError = null;
            } catch (error) {
                resolveError = error;
            }
        }
    }

    if (!pathInfo) {
        const error =
            resolveError || new HttpError(500, 'Failed to resolve video path');
        const status = error instanceof HttpError ? error.status : 500;
        const message = error.message || 'Failed to resolve video path';
        console.log(
            `REQ_ERR id=${requestId.slice(0, 8)} path="${videoPath.slice(0, 300)}" ` +
            `status=${status} error="${redactSecrets(message)}"`
        );

        const notFound = status === 404;
        const exitForMountRecovery =
            notFound && EXIT_ON_NOT_FOUND_ENABLED && canExitOnNotFound();

        if (notFound && EXIT_ON_NOT_FOUND_ENABLED && !exitForMountRecovery) {
            console.log(
                `NOT_FOUND_EXIT_SUPPRESSED id=${requestId.slice(0, 8)} ` +
                `path="${videoPath.slice(0, 300)}" cooldown=${NOT_FOUND_EXIT_COOLDOWN_MS}ms`
            );
        }

        if (exitForMountRecovery) {
            recordNotFoundExit();
            console.log(
                `NOT_FOUND_EXIT id=${requestId.slice(0, 8)} ` +
                `path="${videoPath.slice(0, 300)}" mediaRoot="${MEDIA_ROOT}" ` +
                `mode=${EXIT_ON_NOT_FOUND_MODE} mount=${MEDIA_ROOT_IS_MOUNT}`
            );
        }

        const response = res.status(status).json({ success: false, error: message });
        if (exitForMountRecovery) {
            const exit = () => shutdown('not-found', 1);
            response.on('finish', exit);
            response.on('close', exit);
            setTimeout(exit, 250);
        }
        return response;
    }

    const key = buildCacheKey(pathInfo, seekKey, keyframe);
    const logPath = pathInfo.fsPath;

    const cached = batch ? null : cacheGet(key);
    if (cached) {
        const result = { success: true, base64: cached.dataUri };
        if (keyframe) result.keyframeTime = cached.keyframeTime;
        res.json(result);
        console.log(
            `CACHE_HIT id=${requestId.slice(0, 8)} path="${logPath}" seek=${seekKey}s ` +
            `saved=${Date.now() - startedAt}ms`
        );
        return;
    }

    let job = inflightMap.get(key);
    if (job) {
        stats.dedupShares++;
        console.log(
            `DEDUP id=${requestId.slice(0, 8)} path="${logPath}" seek=${seekKey}s ` +
            `refs=${job.subscribers.size + 1} state=${job.state}`
        );
    } else {
        if (activeCount >= MAX_CONCURRENT && waitQueue.length >= MAX_QUEUE) {
            stats.queueRejects++;
            console.log(
                `QUEUE_FULL id=${requestId.slice(0, 8)} path="${logPath}" ` +
                `queued=${waitQueue.length} active=${activeCount}`
            );
            return res.status(503).json({ success: false, error: 'Server busy, queue full' });
        }

        job = new Job(key, {
            fsPath: pathInfo.fsPath,
            mediaVersion: JSON.stringify([pathInfo.fsPath, pathInfo.size, pathInfo.mtimeMs]),
            seekKey,
            seekTimes: batch ? seekTimes : undefined,
            keyframe,
            logPath
        });
        inflightMap.set(key, job);
        waitQueue.push(job);
        drainQueue();
    }

    const controller = new AbortController();
    let responseFinished = false;
    let clientDisconnected = false;
    const elapsedBeforeTimers = Date.now() - startedAt;

    const queueTimer = setTimeout(() => {
        if (responseFinished) return;
        if (job.state !== 'queued') return;
        stats.queueTimeouts++;
        controller.abort(
            new HttpError(503, 'Queue wait timeout', ABORT_QUEUE_TIMEOUT)
        );
    }, Math.max(0, QUEUE_WAIT_TIMEOUT_MS - elapsedBeforeTimers));
    if (queueTimer.unref) queueTimer.unref();

    const budgetTimer = setTimeout(() => {
        if (responseFinished) return;
        stats.requestTimeouts++;
        controller.abort(
            new HttpError(504, 'Request timeout', ABORT_REQUEST_TIMEOUT)
        );
    }, Math.max(0, REQUEST_BUDGET_MS - elapsedBeforeTimers));
    if (budgetTimer.unref) budgetTimer.unref();

    const onFinish = () => {
        responseFinished = true;
        clearTimeout(queueTimer);
        clearTimeout(budgetTimer);
    };

    // `req` emits 'close' when the request body has been fully consumed, so it
    // must not be used as a disconnect signal here. A response `close` without
    // `finish` means the client went away while we were still working.
    const onClose = () => {
        if (responseFinished || res.writableEnded) return;
        clientDisconnected = true;
        clearTimeout(queueTimer);
        clearTimeout(budgetTimer);
        stats.clientAborts++;
        console.log(
            `CLIENT_ABORT id=${requestId.slice(0, 8)} path="${logPath}" ` +
            `seek=${seekKey}s state=${job.state}`
        );
        controller.abort(new HttpError(499, 'Client closed request', ABORT_CLIENT));
    };

    res.on('finish', onFinish);
    res.on('close', onClose);

    console.log(
        `REQ id=${requestId.slice(0, 8)} path="${logPath}" seek=${seekKey}s ` +
        `orig="${String(videoPath).slice(0, 300)}" active=${activeCount} queued=${waitQueue.length}`
    );

    try {
        const result = await makeSubscriber(controller.signal, job);

        if (clientDisconnected || responseFinished || res.writableEnded) {
            return;
        }

        res.json(result);
        console.log(
            `REQ_OK id=${requestId.slice(0, 8)} path="${logPath}" seek=${seekKey}s ` +
            `total=${Date.now() - startedAt}ms active=${activeCount} queued=${waitQueue.length}`
        );
    } catch (error) {
        const reason = error instanceof HttpError
            ? error
            : new HttpError(500, error.message || 'Decode failed');

        if (reason.code === ABORT_CLIENT) {
            console.log(
                `REQ_CANCELLED id=${requestId.slice(0, 8)} path="${logPath}" ` +
                `seek=${seekKey}s reason=${reason.code}`
            );
            return;
        }

        if (reason.code === ABORT_QUEUE_TIMEOUT || reason.code === ABORT_REQUEST_TIMEOUT) {
            console.log(
                `REQ_TIMEOUT id=${requestId.slice(0, 8)} path="${logPath}" ` +
                `seek=${seekKey}s reason=${reason.code} waited=${Date.now() - startedAt}ms`
            );
        } else {
            console.log(
                `REQ_ERR id=${requestId.slice(0, 8)} path="${logPath}" ` +
                `seek=${seekKey}s status=${reason.status} error="${reason.message}"`
            );
        }

        if (!clientDisconnected && !res.destroyed && !res.headersSent && !res.writableEnded) {
            res.status(reason.status).json({
                success: false,
                error: reason.message
            });
        }
    } finally {
        clearTimeout(queueTimer);
        clearTimeout(budgetTimer);
        res.off('finish', onFinish);
        res.off('close', onClose);
    }
}

const imagePreviewLimiter = import('p-limit').then(({ default: limit }) =>
    limit(IMAGE_PREVIEW_CONCURRENT)
);
const imagePreviewRequests = new Set();

function renderImagePreview(filePath, decoder, size, signal) {
    const scale = `scale=w='max(1,round(iw*min(1,${size}/max(iw,ih))))':h='max(1,round(ih*min(1,${size}/max(iw,ih))))'`;
    const args = [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
        '-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none',
        '-c:v', decoder, '-threads', '1', '-max_pixels', String(IMAGE_PREVIEW_MAX_PIXELS),
        '-i', filePath,
        '-map', '0:v:0', '-map_metadata', '-1', '-frames:v', '1',
        '-filter_threads', '1', '-vf', `${scale},setsar=1`,
        '-c:v', 'mjpeg', '-threads', '1', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'
    ];

    return new Promise((resolve, reject) => {
        const child = execFile('ffmpeg', args, {
            encoding: 'buffer',
            maxBuffer: IMAGE_PREVIEW_MAX_OUTPUT_BYTES,
            killSignal: 'SIGKILL'
        }, (error, stdout, stderr) => {
            signal.removeEventListener('abort', stop);
            if (error) {
                if (error.code === 'ENOENT' || error.code === 'EACCES' ||
                    error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
                    return reject(new HttpError(500, 'Image conversion failed', 'image_conversion_failed'));
                }
                const details = stderr.toString();
                if (/max_pixels|pixel count/i.test(details)) {
                    return reject(new HttpError(422, 'Image exceeds pixel limit', 'image_too_large'));
                }
                if (/permission denied|operation not permitted/i.test(details)) {
                    return reject(new HttpError(403, 'Image is not readable', 'forbidden_path'));
                }
                if (/no such file or directory/i.test(details)) {
                    return reject(new HttpError(404, 'Image not found', 'not_found'));
                }
                if (/input\/output error|stale file handle|connection reset/i.test(details)) {
                    return reject(new HttpError(503, 'Image storage is unavailable', 'image_storage_unavailable'));
                }
                return reject(new HttpError(415, 'Image could not be decoded', 'invalid_image'));
            }
            if (!stdout.length) {
                return reject(new HttpError(415, 'Image could not be decoded', 'invalid_image'));
            }
            resolve(stdout);
        });
        const stop = () => child.kill('SIGKILL');
        signal.addEventListener('abort', stop, { once: true });
    });
}

app.get('/image-preview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { path: mediaPath, size } = req.query;
    if (typeof mediaPath !== 'string' || mediaPath.length > 4096 ||
        !mediaPath.startsWith('drvs/') || /[\x00\\]/.test(mediaPath) ||
        mediaPath.split('/').some((segment) => segment === '..' || segment === '.' || segment === '') ||
        (size !== '320' && size !== '640')) {
        return res.status(400).json({ success: false, error: 'Invalid path or size' });
    }

    const extension = path.extname(mediaPath).toLowerCase();
    if (!Object.hasOwn(IMAGE_PREVIEW_INPUTS, extension)) {
        return res.status(415).json({ success: false, error: 'Unsupported image format' });
    }
    const limit = await imagePreviewLimiter;
    if (limit.activeCount + limit.pendingCount >= IMAGE_PREVIEW_CONCURRENT + IMAGE_PREVIEW_QUEUE) {
        return res.set('Retry-After', '1').status(503).json({ success: false, error: 'Image preview queue full' });
    }
    if (res.destroyed) return;

    const controller = new AbortController();
    const cancel = () => controller.abort();
    const close = () => {
        cancel();
        res.destroy();
    };
    imagePreviewRequests.add(close);
    res.once('close', cancel);
    const timer = setTimeout(() => {
        cancel();
        if (!res.destroyed) {
            res.status(504).json({ success: false, error: 'Image preview timed out' });
        }
    }, IMAGE_PREVIEW_TIMEOUT_MS);

    try {
        const jpeg = await limit(async () => {
            controller.signal.throwIfAborted();
            await ensureMediaMounted();
            controller.signal.throwIfAborted();
            const file = await resolveMediaPath(mediaPath, { imagePreview: true });
            controller.signal.throwIfAborted();
            if (file.size > IMAGE_PREVIEW_MAX_INPUT_BYTES) {
                throw new HttpError(422, 'Image exceeds file size limit', 'image_too_large');
            }
            return renderImagePreview(file.fsPath, IMAGE_PREVIEW_INPUTS[extension], size, controller.signal);
        });
        if (!controller.signal.aborted) {
            res.type('jpeg').set('X-Content-Type-Options', 'nosniff').end(jpeg);
        }
    } catch (error) {
        if (!controller.signal.aborted) {
            const status = error instanceof HttpError ? error.status : 500;
            const message = error instanceof HttpError ? error.message : 'Image preview failed';
            res.status(status).json({ success: false, error: message });
        }
    } finally {
        clearTimeout(timer);
        res.removeListener('close', cancel);
        imagePreviewRequests.delete(close);
    }
});

app.get('/healthz', (req, res) => {
    res.json({
        status: 'ok',
        active: activeCount,
        queued: waitQueue.length,
        inflight: inflightMap.size,
        cache: {
            entries: cache.size,
            bytes: cacheBytes,
            maxEntries: CACHE_MAX_ENTRIES,
            maxBytes: CACHE_MAX_BYTES,
            ttlMs: CACHE_TTL_MS
        },
        limits: {
            maxConcurrent: MAX_CONCURRENT,
            maxQueue: MAX_QUEUE,
            requestBudgetMs: REQUEST_BUDGET_MS,
            queueWaitTimeoutMs: QUEUE_WAIT_TIMEOUT_MS,
            ffmpegTimeoutMs: FFMPEG_TIMEOUT_MS
        },
        smb: smbSnapshot(),
        stats
    });
});

// JSON body parse errors should stay JSON, not Express' HTML error page.
app.use((error, req, res, next) => {
    if (error && error.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, error: 'Invalid JSON body' });
    }
    if (res.headersSent) return next(error);
    console.log(`SERVER_ERR error="${error && error.message}"`);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// Lifecycle / logging
// ---------------------------------------------------------------------------

if (STATS_INTERVAL_MS > 0) {
    const timer = setInterval(() => {
        if (stats.requests === 0 && stats.ffmpegRuns === 0) return;
        console.log(
            `[stats] req=${stats.requests} ok=${stats.completed} cacheHits=${stats.cacheHits} ` +
            `dedup=${stats.dedupShares} ffmpeg=${stats.ffmpegRuns} ffmpegTimeouts=${stats.ffmpegTimeouts} ` +
            `queueRejects=${stats.queueRejects} queueTimeouts=${stats.queueTimeouts} ` +
            `reqTimeouts=${stats.requestTimeouts} clientAborts=${stats.clientAborts} ` +
            `noFrame=${stats.noFrame} errors=${stats.errors} active=${activeCount} ` +
            `queued=${waitQueue.length} cache=${cache.size}/${cacheBytes}B`
        );
    }, STATS_INTERVAL_MS);
    if (timer.unref) timer.unref();
}

const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
        `FFmpeg Server running at http://0.0.0.0:${PORT} ` +
        `(mediaRoot=${MEDIA_ROOT} maxConcurrent=${MAX_CONCURRENT} maxQueue=${MAX_QUEUE} ` +
        `budget=${REQUEST_BUDGET_MS}ms queueWait=${QUEUE_WAIT_TIMEOUT_MS}ms ffmpegTimeout=${FFMPEG_TIMEOUT_MS}ms ` +
        `hwaccel=${USE_HWACCEL ? HWACCEL : 'off'} width=${OUTPUT_WIDTH} q=${JPEG_QUALITY} ` +
        `smbManaged=${SMB_MANAGED ? 'on' : 'off'} smbMount=${mediaIsMounted() ? 'yes' : 'no'} ` +
        `smbCooldown=${SMB_RETRY_COOLDOWN_MS}ms ` +
        `notFoundExit=${EXIT_ON_NOT_FOUND_ENABLED ? 'on' : 'off'}(${EXIT_ON_NOT_FOUND_MODE}) ` +
        `mediaRootMount=${MEDIA_ROOT_IS_MOUNT})`
    );
});

let shuttingDown = false;

function shutdown(signal, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] received ${signal} exitCode=${exitCode}`);

    for (const job of [...inflightMap.values()]) job.cancel('shutdown');
    for (const job of [...waitQueue]) job.cancel('shutdown');
    for (const close of imagePreviewRequests) close();

    server.close(() => {
        process.exit(exitCode);
    });

    setTimeout(() => process.exit(exitCode), FFMPEG_KILL_GRACE_MS + 500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
