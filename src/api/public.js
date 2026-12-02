import { jsonResponse } from '../util/json.js';

export async function handlePublic(request, env, ctx, url, deps = {}) {
    // ==========================================
    // 🚀 新增：CF 节点与落地机房探针接口
    // ==========================================
    if (url.pathname === '/api/trace') {
        const cf = request.cf || {};
        let egressColo = '探测中...';
        try {
            // 请求 CF 官方 trace 接口获取落地机房
            const traceRes = await fetch('https://1.1.1.1/cdn-cgi/trace', {
                headers: { 'User-Agent': 'Mozilla/5.0 (CF-Worker-Trace)' }
            });
            const traceText = await traceRes.text();
            const match = traceText.match(/colo=([A-Z]+)/);
            if (match) egressColo = match[1];
        } catch (e) {
            egressColo = '获取失败';
        }

        return jsonResponse({
            success: true,
            entryCountry: cf.country || '未知',
            entryCity: cf.city || '',
            entryColo: cf.colo || '未知',
            egressColo: egressColo
        });
    }

    // ==========================================
    // 🚀 F5: /api/edge-info — /api/trace 的别名，附带 cacheKey（5 分钟桶 SHA-1）
    // ==========================================
    if (url.pathname === '/api/edge-info') {
        const cf = request.cf || {};
        let egressColo = '探测中...';
        try {
            const traceRes = await fetch('https://1.1.1.1/cdn-cgi/trace', {
                headers: { 'User-Agent': 'Mozilla/5.0 (CF-Worker-Trace)' }
            });
            const traceText = await traceRes.text();
            const match = traceText.match(/colo=([A-Z]+)/);
            if (match) egressColo = match[1];
        } catch (e) {
            egressColo = '获取失败';
        }

        const entryColo = cf.colo || '未知';
        const bucket = Math.floor(Date.now() / 300000);
        let cacheKey = '';
        try {
            const buf = new TextEncoder().encode(`${entryColo}:${egressColo}:${bucket}`);
            const digest = await crypto.subtle.digest('SHA-1', buf);
            cacheKey = Array.from(new Uint8Array(digest)).slice(0, 8)
                .map(b => b.toString(16).padStart(2, '0')).join('');
        } catch (e) { cacheKey = ''; }

        return jsonResponse({
            success: true,
            entryCountry: cf.country || '未知',
            entryCity: cf.city || '',
            entryColo,
            egressColo,
            cacheKey
        });
    }

    // ==========================================
    // 🌟 新增：客户端 RTT 实时极速探针接口
    // 直接返回 204 无内容，且强制不缓存，确保每次都是真实的物理延迟
    // ==========================================
    if (url.pathname === '/__client_rtt__') {
        return new Response(null, {
            status: 204,
            headers: {
                "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
                "Pragma": "no-cache",
                "Expires": "0",
                "Access-Control-Allow-Origin": "*"
            }
        });
    }

    if (request.method === "OPTIONS") {
        return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "*", "Access-Control-Max-Age": "86400" } });
    }

    // ==========================================
    // emby-js 监控移植：公开页面（无需 admin 鉴权）
    // ==========================================
    // 公开 /status 状态页与 /public/<token> 分享页已下线；节点状态仅在管理面板查看。

    return null;
}
