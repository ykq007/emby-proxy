import { beijingDayStr, beijingDayWindow } from '../util/clock.js';
import { createCfApi } from '../cf/api.js';
import { dbAll, dbStmt, dbBatch } from '../db/helpers.js';
import { PREFIX_SELECT } from '../routing/route.js';

export { beijingDayStr, beijingDayWindow };

export function formatBytes(bytes) {
    const units = [[1099511627776, 'TB'], [1073741824, 'GB'], [1048576, 'MB'], [1024, 'KB']];
    for (const [div, u] of units) if (bytes >= div) return (bytes / div).toFixed(2) + ' ' + u;
    return (bytes > 0 ? bytes : 0) + ' B';
}

export function routeTrafficAliasEntries(routes) {
    const safeRe = /^[a-zA-Z0-9\-_]+$/;
    const used = new Set();
    const entries = [];
    for (const route of (routes || [])) {
        const prefix = typeof route === 'string' ? route : route?.prefix;
        if (!prefix || !safeRe.test(prefix)) continue;
        const base = 'p_' + prefix.replace(/[^a-zA-Z0-9_]/g, '_');
        let alias = base, n = 2;
        while (used.has(alias)) alias = base + '_' + n++;
        used.add(alias);
        entries.push({ alias, prefix, route });
    }
    return entries;
}

export async function queryRouteTrafficBytes(env, routes, options = {}) {
    const result = { bytesByPrefix: new Map(), anySuccess: false };
    if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) return result;
    const aliasEntries = routeTrafficAliasEntries(routes);
    if (!aliasEntries.length) return result;

    const cfApi = options.cfApi || createCfApi(env);
    const { startIso, endIso } = beijingDayWindow(options.nowMs);
    const chunkSize = options.chunkSize || 25;
    const chunks = [];
    for (let i = 0; i < aliasEntries.length; i += chunkSize) chunks.push(aliasEntries.slice(i, i + chunkSize));

    await Promise.all(chunks.map(async (chunk) => {
        const sub = chunk.map(({ alias, prefix }) =>
            `${alias}: httpRequestsAdaptiveGroups(limit: 1, filter: { clientRequestPath_like: "/${prefix}%", datetime_geq: "${startIso}", datetime_leq: "${endIso}" }) { sum { edgeResponseBytes } }`
        ).join('\n');
        try {
            const g = await cfApi.graphql(`query { viewer { zones(filter: {zoneTag: "${env.CF_ZONE_ID}"}) { ${sub} } } }`);
            const zoneData = g.ok && g.data?.viewer?.zones?.[0];
            if (!zoneData) return;
            for (const { alias, prefix } of chunk) {
                result.bytesByPrefix.set(prefix, zoneData[alias]?.[0]?.sum?.edgeResponseBytes || 0);
                result.anySuccess = true;
            }
        } catch { /* preserve other chunks on partial failure */ }
    }));
    return result;
}

export async function queryAggregateTrafficBytes(env, type, options = {}) {
    if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) return { ok: false, reason: 'missing-env', message: '未配置' };
    try {
        const cfApi = options.cfApi || createCfApi(env);
        const nowMs = options.nowMs || Date.now();
        const isToday = type === 'today';
        let body;
        if (isToday) {
            const { startIso, endIso } = beijingDayWindow(nowMs);
            body = `httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: "${startIso}", datetime_leq: "${endIso}" }) { sum { edgeResponseBytes } }`;
        } else {
            const dateLeq = new Date(nowMs).toISOString().split('T')[0];
            const dateGeq = new Date(nowMs - type * 86400000).toISOString().split('T')[0];
            body = `httpRequests1dGroups(limit: 10000, filter: { date_geq: "${dateGeq}", date_leq: "${dateLeq}" }) { sum { bytes } }`;
        }
        const gqlRes = await cfApi.graphql(`query { viewer { zones(filter: {zoneTag: "${env.CF_ZONE_ID}"}) { ${body} } } }`);
        if (!gqlRes.ok) {
            return { ok: false, reason: 'api-error', message: `API报错: ${(gqlRes.errors && gqlRes.errors[0]?.message) || gqlRes.error || '未知错误'}` };
        }
        const z = gqlRes.data?.viewer?.zones?.[0];
        let totalBytes = 0;
        if (z) {
            if (isToday) totalBytes = z.httpRequestsAdaptiveGroups?.[0]?.sum?.edgeResponseBytes || 0;
            else (z.httpRequests1dGroups || []).forEach(g => { totalBytes += (g.sum.bytes || 0); });
        }
        return { ok: true, bytes: totalBytes };
    } catch {
        return { ok: false, reason: 'exception', message: '请求异常' };
    }
}

export async function getFormattedCFTraffic(env, type) {
    const result = await queryAggregateTrafficBytes(env, type);
    return result.ok ? formatBytes(result.bytes) : result.message;
}
export const getCFTraffic = getFormattedCFTraffic;

export async function refreshBandwidth(env) {
    if (!env.DB || !env.CF_API_TOKEN || !env.CF_ZONE_ID) return 0;
    const { results: routes } = await dbAll(env, `SELECT ${PREFIX_SELECT} FROM routes`);
    const prefixes = (routes || []).map(r => r.prefix).filter(Boolean);
    if (!prefixes.length) return 0;
    const { bytesByPrefix, anySuccess } = await queryRouteTrafficBytes(env, prefixes);
    if (!anySuccess || !bytesByPrefix.size) return 0;
    const day = beijingDayStr();
    const updatedAt = Math.floor(Date.now() / 1000);
    const stmts = [...bytesByPrefix].map(([prefix, bytes]) => dbStmt(env,
        `INSERT INTO route_bandwidth_today (prefix, day, bytes, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(prefix, day) DO UPDATE SET bytes = excluded.bytes, updated_at = excluded.updated_at`,
        prefix, day, bytes, updatedAt));
    if (stmts.length) await dbBatch(env, stmts);
    return stmts.length;
}
