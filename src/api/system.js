import { probeAll } from '../probes/probe.js';
import { ensureSchema } from '../db/schema.js';
import { dbAll } from '../db/helpers.js';
import { maybeFetchMediaCounts } from '../emby/counts.js';
import { readManualRedirectDomains, writeManualRedirectDomains } from '../routing/validate.js';
import { invalidateConfigCache } from '../proxy/config-cache.js';
import { MEDIA_COUNTS_REFRESH_SELECT } from '../routing/route.js';
import { jsonResponse } from '../util/clock.js';

async function readEgressColo() {
    try {
        const text = await (await fetch('https://1.1.1.1/cdn-cgi/trace', { headers: { 'User-Agent': 'Mozilla/5.0 (CF-Worker-Trace)' } })).text();
        return text.match(/colo=([A-Z]+)/)?.[1] || '探测中...';
    } catch { return '获取失败'; }
}

export async function handlePublic(request, env, ctx, url) {
    if (url.pathname === '/api/trace' || url.pathname === '/api/edge-info') {
        const cf = request.cf || {};
        const entryColo = cf.colo || '未知';
        const egressColo = await readEgressColo();
        const base = { success: true, entryCountry: cf.country || '未知', entryCity: cf.city || '', entryColo, egressColo };
        if (url.pathname === '/api/trace') return jsonResponse(base);
        let cacheKey = '';
        try {
            const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${entryColo}:${egressColo}:${Math.floor(Date.now() / 300000)}`));
            cacheKey = Array.from(new Uint8Array(digest)).slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
        } catch {}
        return jsonResponse({ ...base, cacheKey });
    }
    if (url.pathname === '/__client_rtt__') {
        return new Response(null, {
            status: 204,
            headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache', Expires: '0', 'Access-Control-Allow-Origin': '*' },
        });
    }
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Access-Control-Max-Age': '86400' } });
    }
    return null;
}

export async function handleSystem(request, env, ctx, url) {
    if (url.pathname === '/api/ping-node') {
        const target = url.searchParams.get('url');
        if (!target) return Response.json({ ms: -1 });
        const start = Date.now();
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 2000);
            await fetch(target + '/', { method: 'HEAD', signal: ctrl.signal });
            clearTimeout(timer);
            return Response.json({ ms: Date.now() - start });
        } catch { return Response.json({ ms: -1 }); }
    }

    if (url.pathname === '/api/_probe_now' || url.pathname === '/api/_counts_now') {
        if (!env.ADMIN_TOKEN || (url.searchParams.get('key') || '') !== env.ADMIN_TOKEN) return new Response('forbidden', { status: 403 });
        if (!env.DB) return new Response('no DB', { status: 500 });
        const t0 = Date.now();
        const headers = { 'Cache-Control': 'no-store' };
        try {
            if (url.pathname === '/api/_probe_now') {
                return Response.json({ ok: true, ...(await probeAll(env)), ms: Date.now() - t0 }, { headers });
            }
            await ensureSchema(env);
            const { results: routes } = await dbAll(env, `SELECT ${MEDIA_COUNTS_REFRESH_SELECT} FROM routes WHERE monitor_enabled = 1`);
            const updated = await maybeFetchMediaCounts(env, routes || [], Math.floor(Date.now() / 1000));
            return Response.json({ ok: true, routes: (routes || []).length, updated, ms: Date.now() - t0 }, { headers });
        } catch {
            const msg = url.pathname === '/api/_probe_now' ? '探测记录处理失败' : '媒体计数处理失败';
            return Response.json({ ok: false, error: msg, ms: Date.now() - t0 }, { status: 500, headers });
        }
    }

    if (url.pathname === '/api/speedtest-down') {
        const bytes = Math.min(parseInt(url.searchParams.get('bytes') || '5242880', 10) || 5242880, 50 * 1024 * 1024);
        const chunk = new Uint8Array(65536);
        let sent = 0;
        return new Response(new ReadableStream({
            pull(c) {
                if (sent >= bytes) { c.close(); return; }
                const n = Math.min(chunk.length, bytes - sent);
                c.enqueue(n === chunk.length ? chunk : chunk.subarray(0, n));
                sent += n;
            },
        }), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes), 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
    }

    if (url.pathname === '/api/manual-redirect-domains') {
        if (!env.DB) return Response.json({ success: false, error: '未绑定 D1 数据库' });
        await ensureSchema(env);
        if (request.method === 'GET') return Response.json({ success: true, domains: await readManualRedirectDomains(env) });
        if (request.method === 'POST') {
            try {
                const body = await request.json();
                const domains = await writeManualRedirectDomains(env, body.domains);
                invalidateConfigCache();
                return Response.json({ success: true, domains });
            } catch (e) { return Response.json({ success: false, error: e.message }, { status: 400 }); }
        }
        return new Response('Method not allowed', { status: 405 });
    }

    return null;
}
