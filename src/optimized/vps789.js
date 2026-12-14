import { dbStmt, dbBatch } from '../db/helpers.js';
import { kvGet, kvSetStmt, OPTIMIZED_VPS789_FETCHED_AT_KEY } from '../db/kv.js';

export const CFIP_TOP20_URL = 'https://vps789.com/openApi/cfIpTop20';
export const VPS789_TTL_MS = 12 * 60 * 60 * 1000;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const DOMAIN_RE = /^[a-z0-9.-]+$/;

export function parseCfIpTop20(json) {
    const good = Array.isArray(json?.data?.good) ? json.data.good : [];
    const seen = new Set();
    const out = [];
    for (const entry of good) {
        const domain = String(entry?.ip ?? '').trim().toLowerCase();
        if (!domain || IPV4_RE.test(domain) || domain.includes(':') || !DOMAIN_RE.test(domain) || seen.has(domain)) continue;
        seen.add(domain);
        out.push({ domain, note: 'vps789' });
    }
    return out;
}

export async function fetchCfIpTop20(env, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetchImpl(CFIP_TOP20_URL, { signal: ctrl.signal });
        if (!res?.ok) return null;
        const json = await res.json().catch(() => null);
        if (!json || json.code !== 0) return null;
        const domains = parseCfIpTop20(json);
        return domains.length ? domains : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
}

export async function reconcileOptimizedDomains(env, domains) {
    if (!env?.DB || !Array.isArray(domains) || !domains.length) return;
    const placeholders = domains.map(() => '?').join(',');
    await dbBatch(env, [
        ...domains.map(d => dbStmt(env, `INSERT OR IGNORE INTO optimized_domains (domain, note, builtin, enabled) VALUES (?, ?, 1, 1)`, d.domain, d.note)),
        dbStmt(env, `DELETE FROM optimized_domains WHERE builtin = 1 AND domain NOT IN (${placeholders})`, ...domains.map(d => d.domain)),
        kvSetStmt(env, OPTIMIZED_VPS789_FETCHED_AT_KEY, Date.now()),
    ]);
}

export async function maybeRefreshOptimizedDomains(env, ctx, opts = {}) {
    if (!env?.DB) return;
    const now = opts.now ?? Date.now();
    const ttlMs = opts.ttlMs ?? VPS789_TTL_MS;
    const fetchedAt = parseInt(await kvGet(env, OPTIMIZED_VPS789_FETCHED_AT_KEY), 10) || 0;
    if (fetchedAt && now - fetchedAt <= ttlMs) return;

    const doRefresh = async () => {
        const domains = await fetchCfIpTop20(env, opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {});
        if (domains) await reconcileOptimizedDomains(env, domains);
    };
    if (fetchedAt && ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(doRefresh());
    else await doRefresh();
}
