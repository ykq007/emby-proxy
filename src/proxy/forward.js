// 把一个请求发给节点并整理回应（生产 proxyRequest 在路由、网关、viewer 之后调用）。
// 流程：多地址按健康排序故障转移（协议回退 + 403 逐级换头 + 每地址 15s 超时）→ 3xx 改写 →
//       响应体改写（PlaybackInfo / System/Info / 播放列表 / HTML·JS 里泄露的节点地址）→ 静态缓存 / R2 海报。
import { buildUpstreamHeaders } from '../emby/headers.js';
import { getManualRedirectHosts, hostMatchesAllowlist } from '../routing/manual-redirect-allowlist.js';
import { fetchWithSchemeFallback, attempt403Cascade } from '../net/fallback.js';
import { orderUpstreamsByHealth, markUpstreamFailure, markUpstreamSuccess } from './circuit-breaker.js';
import { posterCacheKey, r2GetImage, r2PutImage } from './poster-cache.js';

// 海报/图片请求识别（仅图片，不含 js/css）——用于 R2 持久缓存读写门控。
const IMG_REQ_RE = /\.(jpe?g|gif|png|svg|ico|webp|avif)$/i;
const IMG_PATH_RE = /(\/Images\/|\/Icons\/|\/Branding\/|\/emby\/covers\/)/i;
function isImageReq(pathname) { return IMG_REQ_RE.test(pathname) || IMG_PATH_RE.test(pathname); }

const STATIC_REQ_RE = /\.(js|css|woff2?|ttf|otf|map|webmanifest|srt|ass|vtt|sub)$/i;
const MAX_UPSTREAM_TIMEOUT_MS = 15000;
const CONDITIONAL_HEADERS = ['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since'];
const PERSONAL_HEADERS = ['authorization', 'cookie', 'x-emby-token', 'x-mediabrowser-token', 'x-emby-authorization'];
const hasAny = (headers, keys) => keys.some(k => headers.has(k));

// R2 只存完整的公共图片，没有条件请求、分段或按用户区分表示的能力。
function canShareAsset(headers, search) {
    if (hasAny(headers, PERSONAL_HEADERS) || headers.has('cache-control') || headers.has('pragma')) return false;
    // 查询串是 R2 键的一部分。只接受常见的图片变体和静态资源版本参数。
    for (const key of new URLSearchParams(search).keys()) {
        if (!/^(tag|v|version|width|height|maxwidth|maxheight|fillwidth|fillheight|quality|format|cropwhitespace|enableimageenhancers)$/i.test(key)) return false;
    }
    return true;
}

// request：客户端请求（头、方法、请求体照它发；它的 URL 决定代理自身 origin 与响应改写的判定）。
// t: { targets: 节点地址[], path: 节点上的路径, search: 查询串（默认 request 的）, mode, customHeaders,
//      cache: 静态资源缓存（默认开）, prefix: 节点前缀（R2 键）, publicPrefix: 改写后地址的路径前缀（默认 /<prefix>）,
//      manualRedirectSet: 3xx 原样透传的域名, timing: { tStart, d1Ms, cacheHit }（Server-Timing 诊断） }
export async function forwardToNode(request, env, ctx, t) {
    const url = new URL(request.url);
    const proxyOrigin = url.origin;
    const targetUrls = t.targets; const remainingPath = t.path || '';
    const search = t.search ?? url.search;
    const currentMode = t.mode || 'off'; const customHeadersRaw = t.customHeaders || '';
    const enableCache = t.cache !== false; const matchedPrefix = t.prefix || null;
    const { tStart = Date.now(), d1Ms = 0, cacheHit = false } = t.timing || {};

    // ==========================================
    // 2.8 无伪装模式下的源站反代 (含强力防 403 引擎)
    // ==========================================
    // 只重试无请求体的读取。写操作可能已被上游接受，不能因超时再次发送。
    // Viewer 的 401 重登由其网关单独判断；此处不克隆、缓冲或重放请求体。
    const canRetry = !request.body && (request.method === 'GET' || request.method === 'HEAD');
    const conditional = hasAny(request.headers, CONDITIONAL_HEADERS);
    const image = isImageReq(url.pathname);
    const staticAsset = image || STATIC_REQ_RE.test(url.pathname);
    const canCache = enableCache && staticAsset && request.method === 'GET' && !conditional
        && matchedPrefix && remainingPath && !customHeadersRaw && canShareAsset(request.headers, search);
    const r2Key = canCache && image && env.POSTER_CACHE ? posterCacheKey(matchedPrefix, remainingPath + search) : null;
    if (r2Key) {
        const cached = await r2GetImage(env, r2Key);
        if (cached) return cached;
    }

    let finalResponse = null;
    let triedUpstreamIndex = -1; let triedUpstreamCount = 0;

    // #14: 上游故障转移循环耗时（从进入循环前到拿到 finalResponse/耗尽为止）。
    const tUpstreamStart = Date.now();

    for (const i of orderUpstreamsByHealth(targetUrls, Date.now())) {
        const targetUrlStr = targetUrls[i] + remainingPath + search; const targetUrl = new URL(targetUrlStr);
        const newHeaders = buildUpstreamHeaders(request, targetUrl, currentMode, customHeadersRaw);

        // F2: 每个上游 15s 超时；超时按上游失败处理并故障转移
        const abortCtrl = new AbortController();
        const timeoutId = setTimeout(() => abortCtrl.abort(), MAX_UPSTREAM_TIMEOUT_MS);

        const fetchInit = { method: request.method, headers: newHeaders, redirect: 'manual', signal: abortCtrl.signal };

        // 只让完整的静态 GET 使用边缘缓存。200 遵守源站指令，不强制覆盖 private/no-store。
        // 其他资源保留原有的零 TTL 回源路径；条件/范围请求明确绕过缓存。
        if (canCache) fetchInit.cf = { cacheEverything: true, cacheTtlByStatus: { '201-599': -1 } };
        else if (conditional || staticAsset) fetchInit.cache = 'no-store';
        else fetchInit.cf = { cacheTtl: 0 };

        if (request.body) { fetchInit.body = request.body; fetchInit.duplex = 'half'; }

        triedUpstreamCount++;
        try {
            let response = await fetchWithSchemeFallback(targetUrl, fetchInit, canRetry);
            // 条件和范围请求不能走会剥掉这些头的降级路径。
            if (response.status === 403 && canRetry && !conditional) {
                const cascaded = await attempt403Cascade(targetUrl, newHeaders, fetchInit, currentMode);
                if (cascaded) {
                    response.body?.cancel().catch(() => {});
                    response = cascaded;
                }
            }
            if (response.status === 502 || response.status === 503 || response.status === 504) {
                markUpstreamFailure(targetUrls[i], Date.now());
                if (canRetry) {
                    response.body?.cancel().catch(() => {});
                    continue;
                }
            } else {
                markUpstreamSuccess(targetUrls[i]);
            }
            triedUpstreamIndex = i;
            finalResponse = response; break;
        } catch {
            markUpstreamFailure(targetUrls[i], Date.now());
            if (!canRetry) break;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    const upstreamMs = Date.now() - tUpstreamStart;

    if (!finalResponse) {
        const message = canRetry ? 'Worker Proxy Failover Exhausted.' : 'Upstream request failed; not retried.';
        return new Response(message, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    // Location 相对实际响应 URL 解析；合成响应可能没有 url，使用胜出地址而非首地址。
    const upstreamUrl = new URL(finalResponse.url || targetUrls[triedUpstreamIndex] + remainingPath + search);
    const responseHeaders = new Headers(finalResponse.headers);
    const publicAsset = canCache && finalResponse.status === 200
        && !hasAny(responseHeaders, ['set-cookie', 'content-range', 'vary']);
    if (!publicAsset) responseHeaders.set('Cache-Control', 'no-store');

    // F2: 可选调试 header，仅在 env.DEBUG_FAILOVER === '1' 时输出
    if (env.DEBUG_FAILOVER === '1') {
        responseHeaders.set('X-Proxy-Upstream-Index', String(triedUpstreamIndex));
        responseHeaders.set('X-Proxy-Upstream-Tries', String(triedUpstreamCount));
    }

    // #14: 可选诊断 header，仅在 env.DEBUG_TIMING === '1' 时输出（同 DEBUG_FAILOVER 的 on/off 模式）。
    // 放在这里（早于 3xx/响应体重写分支）是为了让所有共用 responseHeaders 的返回路径
    // （含 rewrite 分支的 early return）都带上该 header；total 在此刻打点，
    // 因此 rewrite 分支实际总耗时会略高于 header 里的 total（可接受的取舍，见 #14 说明）。
    if (env.DEBUG_TIMING === '1') {
        const totalMs = Date.now() - tStart;
        const d1Desc = cacheHit ? 'hit' : 'miss';
        responseHeaders.set('Server-Timing',
            `d1;dur=${d1Ms};desc="${d1Desc}", upstream;dur=${upstreamMs}, total;dur=${totalMs}`);
    }

    // 统一前缀变量，确保绝对安全，不会抛出未定义错误
    // 假设你前面获取路由节点的变量叫 matchedPrefix，如果有值就带上斜杠
    const safePrefix = t.publicPrefix ?? (matchedPrefix ? `/${matchedPrefix}` : '');

    // ==========================================
    // 🚀 修复版 302 拦截：恢复 URL 编码 + F3 白名单透传
    // ==========================================
    if ([301, 302, 303, 307, 308].includes(finalResponse.status)) {
        const location = responseHeaders.get('Location');
        if (location) {
            // F3: 若 Location 指向白名单域名，则直接透传 3xx，不再套代理前缀
            let absHost = null;
            try {
                if (/^https?:\/\//i.test(location)) absHost = new URL(location).host.toLowerCase();
                else if (location.startsWith('//')) absHost = new URL(upstreamUrl.protocol + location).host.toLowerCase();
            } catch (e) {}
            // 显式注入的内存 allowlist（测试/特殊部署用）优先，且本身不产生 D1 读；
            // 否则用已取到的 config.manualRedirectSet（缓存命中即零 D1 读）。
            const allowlist = env?.MANUAL_REDIRECT_ALLOWLIST
                ? await getManualRedirectHosts(env)
                : (t.manualRedirectSet || new Set());
            if (absHost && hostMatchesAllowlist(absHost, allowlist)) {
                responseHeaders.set('Access-Control-Allow-Origin', '*');
                finalResponse.body?.cancel().catch(() => {});
                responseHeaders.delete('Content-Length');
                responseHeaders.delete('Content-Encoding');
                return new Response(null, { status: finalResponse.status, headers: responseHeaders });
            }

            if (/^https?:\/\//i.test(location)) {
                // 绝对地址：套代理前缀 + encodeURIComponent，防止播放器解析重定向头时发疯
                responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(location)}`);
            } else if (location.startsWith('//')) {
                // 协议相对地址 //host/path：补全协议后按绝对处理
                const abs = upstreamUrl.protocol + location;
                responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(abs)}`);
            } else if (location.startsWith('/')) {
                // 根相对地址 /path：补回节点前缀，避免客户端逃出代理
                if (safePrefix) responseHeaders.set('Location', `${safePrefix}${location}`);
            } else {
                // 裸相对地址 foo/bar：相对源站请求地址解析后按绝对处理
                try {
                    const abs = new URL(location, upstreamUrl).href;
                    responseHeaders.set('Location', `${safePrefix}/${encodeURIComponent(abs)}`);
                } catch (e) { /* 解析失败则保持原样 */ }
            }
        }
    }

    responseHeaders.set('Access-Control-Allow-Origin', '*');

    // ==========================================
    // 2.10 响应体重写 (PlaybackInfo / M3U8 / 前后端分离自动兼容)
    // ==========================================

    // 🌟 前后端分离核心：前端 origin 已知，响应体里出现的其他 origin 就是泄露的后端地址
    const frontendOrigin = upstreamUrl.origin;

    // 通用 URL 改写：把非前端、非代理自身的绝对 URL 都套上代理前缀
    // 正则只匹配到合法 URL 字符结束（不吃引号、空白、括号、逗号、分号）
    function rewriteBackendUrls(text) {
        return text.replace(/https?:\/\/[^\s"'`<>{}|\\^[\]#,;)]+/g, matched => {
            // 去掉尾部可能被误匹配的标点
            const trail = matched.match(/[.,;)]+$/)?.[0] || '';
            const clean = trail ? matched.slice(0, -trail.length) : matched;
            try {
                const u = new URL(clean);
                if (u.origin !== frontendOrigin && u.origin !== proxyOrigin) {
                    return proxyOrigin + safePrefix + '/' + clean + trail;
                }
            } catch (e) { }
            return matched;
        });
    }

    const contentType = (responseHeaders.get("content-type") || '').toLowerCase();
    const pathLower = url.pathname.toLowerCase();

    // 判断是否需要做响应体重写，避免对不需要处理的请求读取 body
    const needsJsonPlayback = finalResponse.status === 200 && contentType.includes("json") && pathLower.includes("playbackinfo");
    const needsSystemInfo = finalResponse.status === 200 && contentType.includes("json") && /\/system\/info(\/public)?$/i.test(pathLower);
    const needsManifest = finalResponse.status === 200 && (
        pathLower.endsWith('.m3u8') || pathLower.endsWith('.mpd') ||
        contentType.includes('mpegurl') || contentType.includes('dash+xml')
    );
    const needsHtmlJs = finalResponse.status === 200 && frontendOrigin && (
        contentType.includes('text/html') || contentType.includes('text/javascript') || contentType.includes('application/javascript')
    );

    if (request.method !== 'HEAD' && finalResponse.body && (needsJsonPlayback || needsSystemInfo || needsManifest || needsHtmlJs)) {
        try {
            const bodyText = await finalResponse.text();

            // ① PlaybackInfo：重写 DirectStreamUrl / TranscodingUrl
            if (needsJsonPlayback) {
                try {
                    const data = JSON.parse(bodyText);
                    let modified = false;
                    if (data && data.MediaSources) {
                        data.MediaSources.forEach(source => {
                            ['DirectStreamUrl', 'TranscodingUrl'].forEach(key => {
                                if (source[key] && source[key].startsWith('http') && !source[key].startsWith(proxyOrigin)) {
                                    source[key] = proxyOrigin + safePrefix + '/' + source[key];
                                    modified = true;
                                }
                            });
                        });
                    }
                    if (modified) {
                        responseHeaders.delete("Content-Length");
                        return new Response(JSON.stringify(data), { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
                    }
                } catch (e) { console.log("PlaybackInfo 重写失败:", e.message); }
            }

            // ② System/Info(/Public)：前后端分离场景下把 Address/LocalAddress 指向代理
            if (needsSystemInfo) {
                try {
                    const data = JSON.parse(bodyText);
                    let modified = false;
                    ['Address', 'LocalAddress'].forEach(key => {
                        if (data[key] && data[key].startsWith('http') && !data[key].startsWith(proxyOrigin)) {
                            data[key] = proxyOrigin + safePrefix;
                            modified = true;
                        }
                    });
                    if (modified) {
                        responseHeaders.delete("Content-Length");
                        return new Response(JSON.stringify(data), { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
                    }
                } catch (e) { console.log("System/Info 重写失败:", e.message); }
            }

            // ③ M3U8 / DASH 播放列表 (HLS .m3u8 + DASH .mpd)
            if (needsManifest) {
                if (bodyText.includes('http://') || bodyText.includes('https://')) {
                    const rewritten = rewriteBackendUrls(bodyText);
                    responseHeaders.delete("Content-Length");
                    return new Response(rewritten, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
                }
            }

            // ④ HTML / JS：检测并改写泄露的后端地址
            if (needsHtmlJs) {
                // 只有真的包含异源 URL 才做替换，避免修改无需处理的页面
                const urls = bodyText.match(/https?:\/\/[^\s"'`<>{}|\\^[\]#,;)]+/g) || [];
                const hasLeakedBackend = urls.some(u => {
                    try { const o = new URL(u).origin; return o !== frontendOrigin && o !== proxyOrigin; } catch (e) { return false; }
                });
                if (hasLeakedBackend) {
                    const rewritten = rewriteBackendUrls(bodyText);
                    responseHeaders.delete("Content-Length");
                    return new Response(rewritten, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
                }
            }

            // 没有命中任何重写逻辑，原样返回已读取的文本
            responseHeaders.delete("Content-Length");
            return new Response(bodyText, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });

        } catch {
            // text() 失败后原流已不可再读。
            return new Response('Incomplete upstream response.', { status: 502, headers: { 'Cache-Control': 'no-store' } });
        }
    }

    // 仅为未声明缓存策略的公共资源提供默认值。R2 不能替源站延长有效期。
    if (publicAsset && !hasAny(responseHeaders, ['cache-control', 'expires', 'pragma', 'cdn-cache-control', 'cloudflare-cdn-cache-control'])) {
        responseHeaders.set('Cache-Control', 'public, max-age=86400');
        if (r2Key) r2PutImage(env, r2Key, finalResponse, ctx);
    }

    return new Response(finalResponse.body, { status: finalResponse.status, statusText: finalResponse.statusText, headers: responseHeaders });
}
