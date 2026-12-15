import { dbAll, dbStmt, dbBatch } from '../db/helpers.js';
import { ensureSchema } from '../db/schema.js';
import { probeEmbyNode } from '../emby/client.js';
import { PROBE_SELECT, idleAuthCacheCleanupStmt } from '../routing/route.js';
import { kvGet, kvSetStmt, EMBY_LAST_ROLLUP_TS_KEY } from '../db/kv.js';

const ROLLUP_INTERVAL_S = 3600;
const RETENTION_PROBE_S = 24 * 3600;
const RETENTION_HOURLY_S = 30 * 86400;
const AUTH_IDLE_S = 14 * 86400;
const PROBE_CONCURRENCY = 6;
const FRESH_S = 240;
const PAGE_SIZE = 12;
const MAX_HOPS = 48;
const HOPS_PER_PROBE = 3;
const RETRY_AFTER_MS = 3000;

export async function maybeRollupHourly(env, now) {
    const lastTs = parseInt(await kvGet(env, EMBY_LAST_ROLLUP_TS_KEY) || '0', 10) || 0;
    if (now - lastTs < ROLLUP_INTERVAL_S) return;
    const currentHourStart = Math.floor(now / 3600) * 3600;
    await dbBatch(env, [
        dbStmt(env, `INSERT OR REPLACE INTO emby_probe_hourly (prefix, hour_ts, ok_count, fail_count, avg_ms, p95_ms)
            SELECT prefix, (ts / 3600) * 3600 AS hour_ts,
                   SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END), SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),
                   CAST(AVG(ms) AS INTEGER), MAX(ms)
              FROM emby_probes WHERE ts < ? GROUP BY prefix, hour_ts`, currentHourStart),
        dbStmt(env, 'DELETE FROM emby_probes WHERE ts < ?', now - RETENTION_PROBE_S),
        dbStmt(env, 'DELETE FROM emby_probe_hourly WHERE hour_ts < ?', now - RETENTION_HOURLY_S),
        idleAuthCacheCleanupStmt(env, now, AUTH_IDLE_S),
        kvSetStmt(env, EMBY_LAST_ROLLUP_TS_KEY, now),
    ]);
}

export function probeTargetFor(routeTarget) {
    const first = String(routeTarget || '').split(',').map(s => s.trim()).filter(Boolean)[0];
    return first ? first.replace(/\/+$/, '') : null;
}

export async function probeOne(route, opts) {
    const base = probeTargetFor(route.target);
    return base ? { prefix: route.prefix, ...(await probeEmbyNode(base, route.custom_headers, opts)) }
        : { prefix: route.prefix, ok: false, ms: 0, status: 0 };
}

async function probeWithPool(routes, limit = PROBE_CONCURRENCY, opts) {
    const results = new Array(routes.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, routes.length) }, async () => {
        for (let i; (i = next++) < routes.length;) results[i] = await probeOne(routes[i], opts);
    }));
    return results;
}

export async function probeAll(env) {
    await ensureSchema(env);
    const started = Date.now();
    const now = Math.floor(started / 1000);
    const { results } = await dbAll(env, `
        SELECT ${PROBE_SELECT},
               (SELECT MAX(ts) FROM emby_probes WHERE prefix = routes.prefix AND ts <= ?) AS last_ts
          FROM routes WHERE monitor_enabled = 1 ORDER BY last_ts, prefix LIMIT ?`, now, PAGE_SIZE + 1);
    const due = results.filter(r => !r.last_ts || now - r.last_ts >= FRESH_S);
    const routes = due.slice(0, PAGE_SIZE);
    if (!routes.length) {
        await maybeRollupHourly(env, now);
        return results.length ? { skipped: 'fresh', age_s: now - results[0].last_ts } : { skipped: 'empty' };
    }

    let hops = 0;
    const doFetch = env.EMBY_FETCH || fetch;
    const opts = {
        fetchImpl: (...args) => {
            if (hops >= MAX_HOPS) throw new Error('Probe budget exhausted');
            hops++;
            return doFetch(...args);
        },
    };
    const probes = await probeWithPool(routes, PROBE_CONCURRENCY, opts);
    const retryBudget = Math.min(PROBE_CONCURRENCY, Math.floor((MAX_HOPS - hops) / HOPS_PER_PROBE));
    const retry = probes.flatMap((p, i) => !p.ok ? [i] : []).slice(0, retryBudget);
    let retried = 0;
    if (retry.length && Date.now() - started < 30000) {
        await new Promise(r => setTimeout(r, RETRY_AFTER_MS));
        const rechecked = await probeWithPool(retry.map(i => routes[i]), PROBE_CONCURRENCY, opts);
        retry.forEach((idx, j) => { probes[idx] = rechecked[j]; });
        retried = retry.length;
    }

    const finished = Math.floor(Date.now() / 1000);
    await dbBatch(env, probes.map(p => dbStmt(env,
        'INSERT OR REPLACE INTO emby_probes(prefix, ts, ok, ms, status) VALUES(?,?,?,?,?)',
        p.prefix, finished, p.ok ? 1 : 0, p.ms | 0, p.status | 0)));
    await maybeRollupHourly(env, finished);
    return { checked: probes.length, failed: probes.filter(p => !p.ok).length, retried, hops, more: due.length > PAGE_SIZE };
}
