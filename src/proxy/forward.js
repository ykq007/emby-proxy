import { buildUpstreamHeaders } from '../emby/headers.js';
import { getManualRedirectHosts, hostMatchesAllowlist } from '../routing/validate.js';
import { fetchWithSchemeFallback, attempt403Cascade } from '../net/fallback.js';
import { orderUpstreamsByHealth, markUpstreamFailure, markUpstreamSuccess } from './engine.js';
import { posterCacheKey, r2GetImage, r2PutImage } from './poster-cache.js';

const IMG_REQ_RE = /\.(jpe?g|gif|png|svg|ico|webp|avif)$/i;
const IMG_PATH_RE = /(\/Images\/|\/Icons\/|\/Branding\/|\/emby\/covers\/)/i;
const isImageReq = (p) => IMG_REQ_RE.test(p) || IMG_PATH_RE.test(p);
const STATIC_REQ_RE = /\.(js|css|woff2?|ttf|otf|map|webmanifest|srt|ass|vtt|sub)$/i;
const MAX_UPSTREAM_TIMEOUT_MS = 15000;
const CONDITIONAL_HEADERS = ['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since'];
const PERSONAL_HEADERS = ['authorization', 'cookie', 'x-emby-token', 'x-mediabrowser-token', 'x-emby-authorization'];
const hasAny = (headers, keys) => keys.some(k => headers.has(k));

function canShareAsset(headers, search) {
    if (hasAny(headers, PERSONAL_HEADERS) || headers.has('cache-control') || headers.has('pragma')) return false;
    for (const key of new URLSearchParams(search).keys()) {
        if (!/^(tag|v|version|width|height|maxwidth|maxheight|fillwidth|fillheight|quality|format|cropwhitespace|enableimageenhancers)$/i.test(key)) return false;
    }
    return true;
}

function rewriteJsonUrls(obj, keys, proxyOrigin, targetVal) {
    let modified = false;
    for (const key of keys) {
        if (obj?.[key]?.startsWith('http') && !obj[key].startsWith(proxyOrigin)) {
            obj[key] = targetVal(obj[key]);
            modified = true;
        }
    }
    return modified;
}

export async function forwardToNode(request, env, ctx, t) {
    const url = t.url ?? new URL(request.url);
    const targetUrls = t.targets;
    const remainingPath = t.path || '';
    const search = t.search ?? url.search;
    const currentMode = t.mode || 'off';
    const customHeadersRaw = t.customHeaders || '';
    const matchedPrefix = t.prefix || null;
    const { tStart = Date.now(), d1Ms = 0, cacheHit = false } = t.timing || {};

    const canRetry = !request.body && (request.method === 'GET' || request.method === 'HEAD');
    const conditional = hasAny(request.headers, CONDITIONAL_HEADERS);
    const image = isImageReq(url.pathname);
    const staticAsset = image || STATIC_REQ_RE.test(url.pathname);
    const canCache = (t.cache !== false) && staticAsset && request.method === 'GET' && !conditional
        && matchedPrefix && remainingPath && !customHeadersRaw && canShareAsset(request.headers, search);
    const r2Key = canCache && image && env.POSTER_CACHE ? posterCacheKey(matchedPrefix, remainingPath + search) : null;
    if (r2Key) {
        const cached = await r2GetImage(env, r2Key);
        if (cached) return cached;
    }

    let finalResponse = null, winningUrl, triedUpstreamIndex = -1, triedUpstreamCount = 0;
    const tUpstreamStart = Date.now();

    for (const i of orderUpstreamsByHealth(targetUrls, Date.now())) {
        const targetUrl = new URL(targetUrls[i] + remainingPath + search);
        const newHeaders = buildUpstreamHeaders(request, targetUrl, currentMode, customHeadersRaw);
        const abortCtrl = new AbortController();
        const timeoutId = setTimeout(() => abortCtrl.abort(), MAX_UPSTREAM_TIMEOUT_MS);
        const fetchInit = { method: request.method, headers: newHeaders, redirect: 'manual', signal: abortCtrl.signal };
        if (canCache) fetchInit.cf = { cacheEverything: true, cacheTtlByStatus: { '201-599': -1 } };
        else if (conditional || staticAsset) fetchInit.cache = 'no-store';
        else fetchInit.cf = { cacheTtl: 0 };
        if (request.body) { fetchInit.body = request.body; fetchInit.duplex = 'half'; }

        triedUpstreamCount++;
        try {
            let response = await fetchWithSchemeFallback(targetUrl, fetchInit, canRetry);
            if (response.status === 403 && canRetry && !conditional) {
                const cascaded = await attempt403Cascade(targetUrl, newHeaders, fetchInit, currentMode);
                if (cascaded) { response.body?.cancel().catch(() => {}); response = cascaded; }
            }
            if (response.status === 502 || response.status === 503 || response.status === 504) {
                markUpstreamFailure(targetUrls[i], Date.now());
                if (canRetry) { response.body?.cancel().catch(() => {}); continue; }
            } else {
                markUpstreamSuccess(targetUrls[i]);
            }
            winningUrl = targetUrl; triedUpstreamIndex = i; finalResponse = response;
            break;
        } catch {
            markUpstreamFailure(targetUrls[i], Date.now());
            if (!canRetry) break;
        } finally { clearTimeout(timeoutId); }
    }

    const upstreamMs = Date.now() - tUpstreamStart;
    if (!finalResponse) {
        return new Response(canRetry ? 'Worker Proxy Failover Exhausted.' : 'Upstream request failed; not retried.',
            { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    const responseHeaders = new Headers(finalResponse.headers);
    const publicAsset = canCache && finalResponse.status === 200 && !hasAny(responseHeaders, ['set-cookie', 'content-range', 'vary']);
    if (!publicAsset) responseHeaders.set('Cache-Control', 'no-store');
    if (env.DEBUG_FAILOVER === '1') {
        responseHeaders.set('X-Proxy-Upstream-Index', String(triedUpstreamIndex));
        responseHeaders.set('X-Proxy-Upstream-Tries', String(triedUpstreamCount));
    }
    if (env.DEBUG_TIMING === '1') {
        responseHeaders.set('Server-Timing', `d1;dur=${d1Ms};desc="${cacheHit ? 'hit' : 'miss'}", upstream;dur=${upstreamMs}, total;dur=${Date.now() - tStart}`);
    }
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    if (finalResponse.status === 206) {
        return new Response(finalResponse.body, { status: 206, statusText: finalResponse.statusText, headers: responseHeaders });
    }

    const safePrefix = t.publicPrefix ?? (matchedPrefix ? `/${matchedPrefix}` : '');

    if ([301, 302, 303, 307, 308].includes(finalResponse.status)) {
        const location = responseHeaders.get('Location');
        if (location) {
            const upstreamUrl = finalResponse.url ? new URL(finalResponse.url) : winningUrl;
            let absHost = null;
            try {
                if (/^https?:\/\//i.test(location)) absHost = new URL(location).host.toLowerCase();
                else if (location.startsWith('//')) absHost = new URL(upstreamUrl.protocol + location).host.toLowerCase();
            } catch {}
            const allowlist = env?.MANUAL_REDIRECT_ALLOWLIST ? await getManualRedirectHosts(env) : (t.manualRedirectSet || new Set());
            if (absHost && hostMatchesAllowlist(absHost, allowlist)) {
                finalResponse.body?.cancel().catch(() => {});
                responseHeaders.delete('Content-Length');
                responseHeaders.delete('Content-Encoding');
                return new Response(null, { status: finalResponse.status, headers: responseHeaders });
            }
            if (/^https?:\/\//i.test(location)) responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(location)}`);
            else if (location.startsWith('//')) responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(upstreamUrl.protocol + location)}`);
            else if (location.startsWith('/')) { if (safePrefix) responseHeaders.set('Location', `${safePrefix}${location}`); }
            else { try { responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(new URL(location, upstreamUrl).href)}`); } catch {} }
        }
    }

    const canRewrite = finalResponse.status === 200 && request.method !== 'HEAD' && finalResponse.body;
    const contentType = canRewrite ? (responseHeaders.get('content-type') || '') : '';
    const isJson = /json/i.test(contentType);
    const needsJsonPlayback = isJson && /playbackinfo/i.test(url.pathname);
    const needsSystemInfo = isJson && /\/system\/info(\/public)?$/i.test(url.pathname);
    const needsManifest = canRewrite && (/\.(m3u8|mpd)$/i.test(url.pathname) || /mpegurl|dash\+xml/i.test(contentType));
    const needsHtmlJs = /text\/html|text\/javascript|application\/javascript/i.test(contentType);

    if (needsJsonPlayback || needsSystemInfo || needsManifest || needsHtmlJs) {
        const frontendOrigin = (finalResponse.url ? new URL(finalResponse.url) : winningUrl).origin;
        const proxyOrigin = url.origin;
        const rewriteBackendUrls = (text) => text.replace(/https?:\/\/[^\s"'`<>{}|\\^[\]#,;)]+/g, matched => {
            const trail = matched.match(/[.,;)]+$/)?.[0] || '';
            const clean = trail ? matched.slice(0, -trail.length) : matched;
            try {
                const u = new URL(clean);
                if (u.origin !== frontendOrigin && u.origin !== proxyOrigin) return proxyOrigin + safePrefix + '/' + clean + trail;
            } catch {}
            return matched;
        });

        try {
            let outText = await finalResponse.text();
            if (needsJsonPlayback || needsSystemInfo) {
                try {
                    const data = JSON.parse(outText);
                    let modified = false;
                    if (needsJsonPlayback && data?.MediaSources) {
                        for (const src of data.MediaSources) {
                            if (rewriteJsonUrls(src, ['DirectStreamUrl', 'TranscodingUrl'], proxyOrigin, v => `${proxyOrigin}${safePrefix}/${v}`)) modified = true;
                        }
                    } else if (needsSystemInfo) {
                        modified = rewriteJsonUrls(data, ['Address', 'LocalAddress'], proxyOrigin, () => `${proxyOrigin}${safePrefix}`);
                    }
                    if (modified) outText = JSON.stringify(data);
                } catch (e) { console.log('JSON rewrite failed:', e.message); }
            } else if ((needsManifest && (outText.includes('http://') || outText.includes('https://'))) ||
                (needsHtmlJs && (outText.match(/https?:\/\/[^\s"'`<>{}|\\^[\]#,;)]+/g) || []).some(u => {
                    try { const o = new URL(u).origin; return o !== frontendOrigin && o !== proxyOrigin; } catch { return false; }
                }))) {
                outText = rewriteBackendUrls(outText);
            }
            responseHeaders.delete('Content-Length');
            return new Response(outText, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
        } catch {
            return new Response('Incomplete upstream response.', { status: 502, headers: { 'Cache-Control': 'no-store' } });
        }
    }

    if (publicAsset && !hasAny(responseHeaders, ['cache-control', 'expires', 'pragma', 'cdn-cache-control', 'cloudflare-cdn-cache-control'])) {
        responseHeaders.set('Cache-Control', 'public, max-age=86400');
        if (r2Key) r2PutImage(env, r2Key, finalResponse, ctx);
    }
    return new Response(finalResponse.body, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
}
