import { buildUpstreamHeaders } from '../emby/headers.js';
import { touchKeepalivePlayed, touchLastPlay } from '../routing/route.js';
import { beijingDayStr, formatBeijingTimestamp } from '../util/clock.js';
import { guardPrefixScan, applyRequestGate } from './request-gate.js';
import { getConfig } from './config-cache.js';
import { dbStmt, dbBatch } from '../db/helpers.js';
import { handleViewerRequest } from '../viewers/gate.js';
import { forwardToNode } from './forward.js';

export const UPSTREAM_CB = new Map();
const CB_BASE_COOLDOWN_MS = 15000;
const CB_MAX_COOLDOWN_MS = 300000;

export function orderUpstreamsByHealth(urls, now) {
    if (urls.length === 1) return [0];
    const healthy = [], cooling = [];
    for (let i = 0; i < urls.length; i++) {
        const rec = UPSTREAM_CB.get(urls[i]);
        (rec && rec.failUntil > now ? cooling : healthy).push(i);
    }
    return healthy.concat(cooling);
}

export function markUpstreamFailure(url, now) {
    const rec = UPSTREAM_CB.get(url) || { failUntil: 0, consec: 0 };
    rec.consec += 1;
    rec.failUntil = now + Math.min(CB_BASE_COOLDOWN_MS * (2 ** (rec.consec - 1)), CB_MAX_COOLDOWN_MS);
    UPSTREAM_CB.set(url, rec);
}

export const markUpstreamSuccess = (url) => { UPSTREAM_CB.delete(url); };

export const KEEPALIVE_MEM = new Map();
export const LASTPLAY_MEM = new Map();
const parsedTargets = new WeakMap();

function targetsFor(route) {
    let targets = parsedTargets.get(route);
    if (!targets) parsedTargets.set(route, (targets = route.target.split(',').map(s => s.trim()).filter(Boolean)));
    return targets;
}

function throttleWaitUntil(mem, key, ttlSec, ctx, fn) {
    if (!ctx?.waitUntil) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - (mem.get(key) || 0) <= ttlSec) return;
    mem.set(key, nowSec);
    ctx.waitUntil(fn(nowSec));
}

export async function proxyRequest(request, env, ctx, url) {
    let targetUrls = [], currentMode = 'off', enableCache = true, remainingPath = '', customHeadersRaw = '', viewersOn = false;
    const decodedPath = url.pathname.includes('%') ? decodeURIComponent(url.pathname) : url.pathname;
    let matchedPrefix = null, config = null, cacheHit = false, d1Ms = 0;
    const tStart = Date.now();

    if (decodedPath.startsWith('/http://') || decodedPath.startsWith('/https://')) {
        targetUrls = [decodedPath.substring(1)];
    } else {
        const end = decodedPath.indexOf('/', 1);
        const prefix = end < 0 ? decodedPath.slice(1) : decodedPath.slice(1, end);
        if (!prefix) return new Response('Not Found', { status: 404 });

        try {
            if (!env.DB) return new Response('404: Node not found (DB not bound)', { status: 404 });
            const loaded = await getConfig(env, ctx);
            config = loaded.config; cacheHit = loaded.cacheHit; d1Ms = loaded.loadMs;
            if (!config.ok) throw (config.error || new Error('config load failed'));

            const route = config.routesMap.get(prefix);
            if (!route) {
                const scanIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '';
                const blocked = await guardPrefixScan(env, scanIp, Date.now());
                return blocked || new Response('404: Node not found', { status: 404 });
            }

            currentMode = route.mode || 'off';
            enableCache = route.cache_img !== 'off';
            matchedPrefix = prefix;
            remainingPath = end < 0 ? '/' : decodedPath.slice(end);
            targetUrls = targetsFor(route);
            customHeadersRaw = route.custom_headers || '';
            viewersOn = !!route.viewers_enabled;

            if (route.keepalive_days > 0 && isPlaybackRequest(remainingPath, request.method)) {
                throttleWaitUntil(KEEPALIVE_MEM, prefix, 600, ctx, nowSec => touchKeepalivePlayed(env, prefix, nowSec));
            }
            if (isRealPlayback(remainingPath, request.method)) {
                throttleWaitUntil(LASTPLAY_MEM, prefix, 60, ctx, () => touchLastPlay(env, prefix, formatBeijingTimestamp()));
            }
            if (remainingPath.startsWith('/http://') || remainingPath.startsWith('/https://')) {
                targetUrls = [remainingPath.substring(1)];
                remainingPath = '';
            }
        } catch (e) { return new Response('DB Error: ' + e.message, { status: 500 }); }
    }

    if (!targetUrls.length) return new Response('404: Target empty', { status: 404 });

    if (!config && env.DB) {
        const loaded = await getConfig(env, ctx);
        config = loaded.config; cacheHit = loaded.cacheHit; d1Ms = loaded.loadMs;
    }
    if (!config) config = { routesMap: null, countrySet: null, hotlinkSet: null, manualRedirectSet: new Set(), ok: false };

    const gateResp = await applyRequestGate(request, env, config);
    if (gateResp) return gateResp;

    if (viewersOn && env.DB) {
        const viewerResp = await handleViewerRequest(request, env, ctx, {
            prefix: matchedPrefix, path: remainingPath, url,
            forward: (req) => proxyRequest(req, env, ctx, new URL(req.url)),
        });
        if (viewerResp) return viewerResp;
    }

    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
        let wsLastError = null;
        for (const i of orderUpstreamsByHealth(targetUrls, Date.now())) {
            const wsTarget = new URL(targetUrls[i] + remainingPath + url.search);
            try {
                const resp = await fetch(new Request(wsTarget, { headers: buildUpstreamHeaders(request, wsTarget, currentMode, customHeadersRaw) }));
                if (resp.webSocket) { markUpstreamSuccess(targetUrls[i]); return new Response(null, { status: 101, webSocket: resp.webSocket }); }
                markUpstreamFailure(targetUrls[i], Date.now());
                wsLastError = new Error(`Node ${i + 1}: upstream did not upgrade (status ${resp.status})`);
            } catch (err) { markUpstreamFailure(targetUrls[i], Date.now()); wsLastError = err; }
        }
        return new Response('WebSocket upstream failed. Last Error: ' + (wsLastError?.message || 'Unknown Error'), { status: 502 });
    }

    if (/\/PlaybackInfo/i.test(url.pathname) && matchedPrefix && env.DB && ctx?.waitUntil) {
        try {
            const h = request.headers;
            ctx.waitUntil(dbBatch(env, [
                dbStmt(env, `INSERT INTO request_stats (prefix, date, count) VALUES (?, ?, 1) ON CONFLICT(prefix, date) DO UPDATE SET count = count + 1`, matchedPrefix, beijingDayStr()),
                dbStmt(env, `INSERT INTO visitor_logs (prefix, ip, country, ua, colo) VALUES (?, ?, ?, ?, ?)`,
                    matchedPrefix, h.get('cf-connecting-ip') || h.get('x-real-ip') || 'Unknown',
                    h.get('cf-ipcountry') || 'Unknown', h.get('User-Agent') || 'Unknown', request.cf?.colo || ''),
            ]));
        } catch {}
    }

    return forwardToNode(request, env, ctx, {
        url, targets: targetUrls, path: remainingPath, search: url.search, mode: currentMode, customHeaders: customHeadersRaw,
        cache: enableCache, prefix: matchedPrefix, manualRedirectSet: config.manualRedirectSet,
        timing: { tStart, d1Ms, cacheHit },
    });
}

const STREAM_OR_HLS = /^\/(?:emby\/)?(?:(?:Videos|Audio)\/[^/]+\/stream|Videos\/[^/]+\/(?:(?:master|main|live|playlist)\.m3u8|hls\d*\/))/i;
export function isPlaybackRequest(path, method) {
    if (method === 'POST') return /^\/(?:emby\/)?Sessions\/Playing/i.test(path);
    if (method !== 'GET') return false;
    return STREAM_OR_HLS.test(path)
        || /^\/(?:emby\/)?(?:Items\/[^/]+\/(?:PlaybackInfo|Download)|Videos\/[^/]+\/.+\.(?:m3u8|ts|m4s|mp4)|(?:Videos|Audio)\/[^/]+\/(?:Subtitles|original)|Sync\/)/i.test(path);
}

export function isRealPlayback(path, method) {
    if (method === 'POST') return /^\/(?:emby\/)?Sessions\/Playing/i.test(path);
    if (method !== 'GET') return false;
    return STREAM_OR_HLS.test(path) || /^\/(?:emby\/)?Videos\/[^/]+\/.+\.(?:ts|m4s|mp4)$/i.test(path);
}
