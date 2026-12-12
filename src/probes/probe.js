import { dbAll, dbStmt, dbBatch } from '../db/helpers.js';
import { ensureSchema } from '../db/schema.js';
import { probeEmbyNode } from '../emby/client.js';
import { maybeRollupHourly } from './alerts.js';
import { PROBE_SELECT } from '../routing/route.js';

export function probeTargetFor(routeTarget) {
    const first = String(routeTarget || '').split(',').map(s => s.trim()).filter(Boolean)[0];
    if (!first) return null;
    return first.replace(/\/+$/, '');
}

export async function probeOne(route, opts) {
    const base = probeTargetFor(route.target);
    if (!base) return { prefix: route.prefix, ok: false, ms: 0, status: 0 };
    const result = await probeEmbyNode(base, route.custom_headers, opts);
    return { prefix: route.prefix, ...result };
}

// 并发池：限制同时在途的探测请求数量，与 Workers 的 6 路并发连接上限对齐，
// 这样每个 fetch 的 abort 计时器只会在真正发起请求时才开始计时，
// 而不是在排队等待连接槽位时就已经在消耗超时预算。
const PROBE_CONCURRENCY = 6;

async function probeWithPool(routes, limit = PROBE_CONCURRENCY, opts) {
    const results = new Array(routes.length);
    let next = 0;
    async function worker() {
        while (true) {
            const i = next++;
            if (i >= routes.length) return;
            results[i] = await probeOne(routes[i], opts);
        }
    }
    const workers = Array.from({ length: Math.min(limit, routes.length) }, () => worker());
    await Promise.all(workers);
    return results;
}

// One external heartbeat per minute can service several waves of due nodes.
// These are application limits, not claims about a particular Cloudflare plan.
const FRESH_S = 240;
const PAGE_SIZE = 12;
const MAX_HOPS = 48;
const HOPS_PER_PROBE = 3; // probeEmbyNode can try three paths on 404, with manual redirects.
const RETRY_AFTER_MS = 3000;

export async function probeAll(env) {
    await ensureSchema(env);
    const started = Date.now();
    const now = Math.floor(started / 1000);
    // Seek the last valid reading per monitored prefix via (prefix, ts). A new
    // or stale node must not wait behind an unrelated recent or future row.
    const { results } = await dbAll(env, `
        SELECT ${PROBE_SELECT},
               (SELECT MAX(ts) FROM emby_probes
                  WHERE prefix = routes.prefix AND ts <= ?) AS last_ts
          FROM routes WHERE monitor_enabled = 1
         ORDER BY last_ts, prefix LIMIT ?
    `, now, PAGE_SIZE + 1);
    const due = results.filter(r => !r.last_ts || now - r.last_ts >= FRESH_S);
    const routes = due.slice(0, PAGE_SIZE);
    if (!routes.length) {
        // A failed rollup must be recoverable on a fresh tick too.
        await maybeRollupHourly(env, now);
        return results.length
            ? { skipped: 'fresh', age_s: now - results[0].last_ts }
            : { skipped: 'empty' };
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
    // At most one extra wave, with space for every fallback. If the first
    // pass was slow, leave the next tick room instead of retrying into it.
    const retryBudget = Math.min(PROBE_CONCURRENCY, Math.floor((MAX_HOPS - hops) / HOPS_PER_PROBE));
    const retry = probes.flatMap((p, i) => !p.ok ? [i] : []).slice(0, retryBudget);
    let retried = 0;
    if (retry.length && Date.now() - started < 30000) {
        await new Promise(resolve => setTimeout(resolve, RETRY_AFTER_MS));
        const rechecked = await probeWithPool(retry.map(i => routes[i]), PROBE_CONCURRENCY, opts);
        retry.forEach((idx, j) => { probes[idx] = rechecked[j]; });
        retried = retry.length;
    }

    // Stamp completion rather than the start, which can be in an hour that
    // has already been rolled up by another heartbeat.
    const finished = Math.floor(Date.now() / 1000);
    await dbBatch(env, probes.map(p => dbStmt(env,
        'INSERT OR REPLACE INTO emby_probes(prefix, ts, ok, ms, status) VALUES(?,?,?,?,?)',
        p.prefix, finished, p.ok ? 1 : 0, p.ms | 0, p.status | 0)));
    await maybeRollupHourly(env, finished);
    return {
        checked: probes.length, failed: probes.filter(p => !p.ok).length,
        retried, hops, more: due.length > PAGE_SIZE,
    };
}
