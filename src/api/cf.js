import { getCFTraffic } from '../stats/traffic.js';
import { dbAll, dbStmt, dbBatch } from '../db/helpers.js';
import { PREFIX_SELECT } from '../routing/route.js';
import { createCfApi } from '../cf/api.js';

const ROUTE_TRENDS_BATCH = 25;
const cfErr = (res) => res.errors ? JSON.stringify(res.errors) : res.error;

export async function handleCf(request, env, ctx, url, deps = {}) {
    const cfApi = deps.cfApi || createCfApi(env);

    if (url.pathname === '/api/analytics' && request.method === 'GET') {
        if (!env.DB) return Response.json({ success: false, error: '未绑定 D1 数据库' });
        try {
            const [trafficToday, traffic7d, traffic30d, [trendRes, locationsRes, recentsRes]] = await Promise.all([
                getCFTraffic(env, 'today'),
                getCFTraffic(env, 7),
                getCFTraffic(env, 30),
                dbBatch(env, [
                    dbStmt(env, `SELECT date(timestamp, '+8 hours') as date, COUNT(*) as count FROM visitor_logs WHERE timestamp >= datetime('now', '-7 days') GROUP BY date(timestamp, '+8 hours') ORDER BY date ASC`),
                    dbStmt(env, `SELECT country, COUNT(*) as count FROM visitor_logs WHERE timestamp >= datetime('now', '-7 days') GROUP BY country ORDER BY count DESC`),
                    dbStmt(env, `SELECT prefix, datetime(timestamp, '+8 hours') as timestamp, ip, country, ua FROM visitor_logs ORDER BY timestamp DESC LIMIT 20`),
                ]),
            ]);
            return Response.json({
                success: true, trend: trendRes.results, locations: locationsRes.results,
                recents: recentsRes.results, trafficToday, traffic7d, traffic30d,
            });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (url.pathname === '/api/route-trends' && request.method === 'GET') {
        const days = Math.max(1, Math.min(7, parseInt(url.searchParams.get('days') || '7', 10) || 7));
        if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) return Response.json({ ok: false, reason: 'no-cf-token', days, items: [] });
        if (!env.DB) return Response.json({ ok: false, reason: 'no-db', days, items: [] });
        try {
            const now = Date.now();
            const cacheKey = `${env.CF_ZONE_ID}|${days}|${Math.floor(now / 3600000)}`;
            const cache = (globalThis.__routeTrendCache ||= new Map());
            const cached = cache.get(cacheKey);
            if (cached && cached.expireAt > now) return Response.json(cached.payload);

            const { results: routes } = await dbAll(env, `SELECT ${PREFIX_SELECT} FROM routes`);
            if (!routes?.length) return Response.json({ ok: false, reason: 'no-routes', days, items: [] });

            const todayUtc = new Date();
            todayUtc.setUTCHours(0, 0, 0, 0);
            const dayKeys = Array.from({ length: days }, (_, k) =>
                new Date(todayUtc.getTime() - (days - 1 - k) * 86400000).toISOString().split('T')[0]);
            const startIso = new Date(todayUtc.getTime() - (days - 1) * 86400000).toISOString();
            const endIso = new Date(todayUtc.getTime() + 86400000 - 1).toISOString();

            const chunks = [];
            for (let i = 0; i < routes.length; i += ROUTE_TRENDS_BATCH) chunks.push(routes.slice(i, i + ROUTE_TRENDS_BATCH));
            let partial = false;
            const items = (await Promise.all(chunks.map(async (chunk) => {
                const nodes = chunk.map((r, i) =>
                    `r${i}: httpRequestsAdaptiveGroups(limit: ${days}, filter: { clientRequestPath_like: "/${r.prefix}%", datetime_geq: "${startIso}", datetime_leq: "${endIso}" }, orderBy: [date_ASC]) { dimensions { date } sum { edgeResponseBytes } }`
                ).join('\n');
                const g = await cfApi.graphql(`query { viewer { zones(filter: {zoneTag: "${env.CF_ZONE_ID}"}) { ${nodes} } } }`);
                const zone = g.ok ? g.data?.viewer?.zones?.[0] : null;
                if (!zone) partial = true;
                return chunk.map((r, i) => {
                    const byDate = new Map((zone?.[`r${i}`] || []).map(grp => [grp.dimensions?.date, grp.sum?.edgeResponseBytes || 0]));
                    return { prefix: r.prefix, bytes: dayKeys.map(d => byDate.get(d) || 0) };
                });
            }))).flat();

            const payload = { ok: true, days, generated_at: Math.floor(now / 1000), source: 'cf-graphql', items };
            if (!partial) cache.set(cacheKey, { expireAt: now + 30 * 60 * 1000, payload });
            return Response.json(payload);
        } catch (e) { return Response.json({ ok: false, reason: 'graphql-failed', error: e.message, days, items: [] }); }
    }

    if (url.pathname === '/api/deploy' && request.method === 'POST') {
        const { CF_API_TOKEN: cfToken, CF_ACCOUNT_ID: accountId, CF_WORKER_NAME: workerName } = env;
        if (!cfToken || !accountId || !workerName) {
            return Response.json({ success: false, error: '缺少 CF_API_TOKEN, CF_ACCOUNT_ID 或 CF_WORKER_NAME 环境变量' });
        }
        try {
            const body = await request.json();
            if (!body.newCode) return Response.json({ success: false, error: '代码内容为空。' });
            const [serviceRes, bindingsRes] = await Promise.all([
                cfApi.rest(`/accounts/${accountId}/workers/services/${workerName}`),
                cfApi.rest(`/accounts/${accountId}/workers/scripts/${workerName}/bindings`),
            ]);
            const scriptInfo = serviceRes.ok ? (serviceRes.result?.default_environment?.script || serviceRes.result?.script) : null;
            const preservedBindings = Object.entries(env)
                .filter(([, v]) => typeof v === 'string')
                .map(([name, text]) => ({ name, type: 'plain_text', text }));
            if (bindingsRes.ok && Array.isArray(bindingsRes.result)) {
                for (const b of bindingsRes.result) {
                    if (!['plain_text', 'secret_text', 'inherited'].includes(b.type)) preservedBindings.push(b);
                }
            }
            const metadata = {
                main_module: 'worker.js',
                bindings: preservedBindings,
                compatibility_date: scriptInfo?.compatibility_date || '2024-01-01',
                ...(scriptInfo?.compatibility_flags ? { compatibility_flags: scriptInfo.compatibility_flags } : {}),
                ...(scriptInfo?.placement ? { placement: scriptInfo.placement } : {}),
            };
            const formData = new FormData();
            formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
            formData.append('worker.js', new Blob([body.newCode], { type: 'application/javascript+module' }), 'worker.js');
            const putRes = await cfApi.rest(`/accounts/${accountId}/workers/scripts/${workerName}`, { method: 'PUT', body: formData, isForm: true, timeoutMs: 30000 });
            if (!putRes.ok) throw new Error(cfErr(putRes));
            return Response.json({ success: true, msg: '代码更新成功，并已完美保留原有放置地区和兼容配置！' });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (url.pathname === '/api/purge-cache' && request.method === 'POST') {
        if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) return Response.json({ success: false, error: '缺少 CF_API_TOKEN 或 CF_ZONE_ID 变量' });
        try {
            const res = await cfApi.rest(`/zones/${env.CF_ZONE_ID}/purge_cache`, { method: 'POST', body: { purge_everything: true } });
            if (!res.ok) throw new Error(cfErr(res));
            return Response.json({ success: true });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    return null;
}

export function placementFromScript(script) {
    const p = script?.placement;
    const region = p?.region || p?.target?.find?.(t => t?.region)?.region;
    if (region) return { region };
    if (p?.mode === 'smart' || script?.placement_mode === 'smart') return { mode: 'smart' };
    return { mode: 'off' };
}

export async function handlePlacement(request, env, ctx, url, deps = {}) {
    if (url.pathname !== '/api/placement') return null;
    if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_WORKER_NAME) {
        return Response.json({ success: false, msg: '后台变量未配置全！请检查 CF_API_TOKEN, CF_ACCOUNT_ID, CF_WORKER_NAME' });
    }
    const cfApi = deps.cfApi || createCfApi(env);
    if (request.method === 'GET') {
        const res = await cfApi.rest(`/accounts/${env.CF_ACCOUNT_ID}/workers/services/${env.CF_WORKER_NAME}`);
        if (!res.ok) return Response.json({ success: false, msg: 'CF报错: ' + ((res.errors && res.errors[0]?.message) || res.error || '未知错误') });
        return Response.json({ success: true, placement: placementFromScript(res.result?.default_environment?.script || res.result?.script) });
    }
    if (request.method === 'POST') {
        try {
            const body = await request.json();
            const formData = new FormData();
            formData.append('settings', new Blob([JSON.stringify({ placement: body.placement })], { type: 'application/json' }));
            const cfRes = await cfApi.rest(`/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${env.CF_WORKER_NAME}/settings`, { method: 'PATCH', body: formData, isForm: true });
            return cfRes.ok ? Response.json({ success: true, msg: '部署区域修改成功！' })
                : Response.json({ success: false, msg: 'CF报错: ' + ((cfRes.errors && cfRes.errors[0]?.message) || cfRes.error || '未知错误') });
        } catch (e) { return Response.json({ success: false, msg: e.message }); }
    }
    return new Response('Method not allowed', { status: 405 });
}
