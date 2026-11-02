'use strict';

const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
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

const MAX_CONCURRENT = envInt('MAX_CONCURRENT', 6, { min: 1, max: 64 });
const MAX_QUEUE = envInt('MAX_QUEUE', 64, { min: 0, max: 10000 });
const REQUEST_BUDGET_MS = envInt('REQUEST_BUDGET_MS', 24000, { min: 1000, max: 120000 });
const QUEUE_WAIT_TIMEOUT_MS = envInt('QUEUE_WAIT_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
const FFMPEG_TIMEOUT_MS = envInt('FFMPEG_TIMEOUT_MS', 20000, { min: 1000, max: 120000 });
const FFMPEG_KILL_GRACE_MS = envInt('FFMPEG_KILL_GRACE_MS', 1500, { min: 100, max: 10000 });
const MAX_OUTPUT_BYTES = envInt('MAX_OUTPUT_BYTES', 20 * 1024 * 1024, { min: 64 * 1024 });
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

function cacheSet(key, dataUri) {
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

    cache.set(key, { dataUri, bytes, lastAccess: Date.now() });
    cacheBytes += bytes;
}

// ---------------------------------------------------------------------------
// Path handling
// ---------------------------------------------------------------------------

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

async function resolveMediaPath(raw) {
    let sawForbidden = false;

    for (const candidate of pathCandidates(raw)) {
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
    throw new HttpError(404, 'Video not found', 'not_found');
}

function buildCacheKey(pathInfo, seekKey) {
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

    runFfmpeg(job)
        .then((outcome) => {
            if (job.state === 'cancelled') return;

            if (outcome.ok) {
                const result = { success: true, base64: outcome.base64 };
                cacheSet(job.key, result.base64);
                job.settle(result);
                stats.completed++;
                console.log(
                    `DECODE_OK path="${job.meta.logPath}" seek=${job.meta.seekKey}s ` +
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
            }
        })
        .catch((error) => {
            if (job.state === 'cancelled') return;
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

function buildFfmpegArgs(meta) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];

    if (USE_HWACCEL && HWACCEL) args.push('-hwaccel', HWACCEL);

    // Input seeking keeps the current fast behavior. Modern FFmpeg decodes
    // forward from the previous keyframe and discards frames up to the exact
    // requested timestamp, so bookmark times are not rounded by this server.
    args.push('-ss', meta.seekKey);
    args.push('-i', meta.fsPath);
    args.push('-an');
    args.push('-frames:v', '1');
    args.push('-q:v', String(JPEG_QUALITY));
    args.push('-vf', SCALE_FILTER);
    if (FFMPEG_THREADS > 0) args.push('-threads', String(FFMPEG_THREADS));
    args.push('-f', 'image2pipe');
    args.push('-');

    return args;
}

function runFfmpeg(job) {
    return new Promise((resolve) => {
        const args = buildFfmpegArgs(job.meta);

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
        }, FFMPEG_TIMEOUT_MS);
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
                    error: `FFmpeg timed out after ${FFMPEG_TIMEOUT_MS}ms`,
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

app.post('/decode', async (req, res) => {
    stats.requests++;
    const requestId = crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    const startedAt = Date.now();

    let { videoPath, seekTime } = req.body || {};

    if (typeof videoPath !== 'string' || videoPath.length === 0) {
        return res.status(400).json({ error: 'Missing videoPath' });
    }
    if (videoPath.length > 4096 || videoPath.includes('\0')) {
        return res.status(400).json({ error: 'Invalid videoPath' });
    }

    if (seekTime === undefined || seekTime === null) {
        seekTime = DEFAULT_SEEK_SECONDS;
    }
    seekTime = Number(seekTime);
    if (!Number.isFinite(seekTime) || seekTime < 0) {
        return res.status(400).json({ error: 'Invalid seekTime' });
    }

    const seekKey = Object.is(seekTime, -0) ? '0' : String(seekTime);

    let pathInfo;
    try {
        pathInfo = await resolveMediaPath(videoPath);
    } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        const message = error.message || 'Failed to resolve video path';
        console.log(
            `REQ_ERR id=${requestId.slice(0, 8)} path="${videoPath.slice(0, 300)}" ` +
            `status=${status} error="${message}"`
        );
        return res.status(status).json({ success: false, error: message });
    }

    const key = buildCacheKey(pathInfo, seekKey);
    const logPath = pathInfo.fsPath;

    const cached = cacheGet(key);
    if (cached) {
        res.json({ success: true, base64: cached.dataUri });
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
            seekKey,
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
        `hwaccel=${USE_HWACCEL ? HWACCEL : 'off'} width=${OUTPUT_WIDTH} q=${JPEG_QUALITY})`
    );
});

let shuttingDown = false;

function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] received ${signal}`);

    for (const job of [...inflightMap.values()]) job.cancel('shutdown');
    for (const job of [...waitQueue]) job.cancel('shutdown');

    server.close(() => {
        process.exit(0);
    });

    setTimeout(() => process.exit(0), FFMPEG_KILL_GRACE_MS + 500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
