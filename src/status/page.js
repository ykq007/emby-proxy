import { beijingDayStr } from '../util/clock.js';
import { MEDIA_COUNT_FIELDS, refreshLiveCounts, countsShape, countsDelta, countsTotal } from '../emby/counts.js';
import { routeName, STATUS_CARD_SELECT } from '../routing/route.js';
import { dbStmt, dbBatch } from '../db/helpers.js';

const COUNT_COLS = MEDIA_COUNT_FIELDS.join(', ');
const pushTo = (map, key, val) => {
    let arr = map.get(key);
    if (!arr) map.set(key, (arr = []));
    arr.push(val);
};

function buildStatusCards(routes, s) {
    return routes.map(({ prefix, icon, public_alias, remark }) => {
        const last = s.lastProbeBy.get(prefix) || null;
        const today = s.latestCountsBy.get(prefix) || null;
        const rate = (agg) => agg?.total > 0 ? (agg.ok_count / agg.total) : null;
        return {
            prefix,
            name: routeName({ prefix, public_alias, remark }),
            icon: icon || '',
            ok: !!(last && last.ok),
            latest_ms: last ? (last.ms | 0) : 0,
            latest_ts: last ? last.ts : 0,
            avail_24h: rate(s.agg24By.get(prefix)),
            avail_7d: rate(s.agg7dBy.get(prefix)),
            avail_30d: rate(s.agg30dBy.get(prefix)),
            history: (s.ecgBy.get(prefix) || []).map(p => ({ ok: p.ok, ms: p.ms | 0 })).reverse(),
            trend: (s.trendBy.get(prefix) || []).slice().reverse(),
            counts: countsShape(today),
            counts_delta: countsDelta(today, today ? (s.prevCountsBy.get(prefix) || null) : null),
            show_counts: true,
        };
    });
}

export async function loadStatusData(env, opts = {}) {
    const limitPrefix = opts.prefix || null;
    const now = Math.floor(Date.now() / 1000);
    const currentHourStart = Math.floor(now / 3600) * 3600;
    const today = beijingDayStr();
    const andPrefix = limitPrefix ? ' AND prefix = ?' : '';
    const wherePrefix = limitPrefix ? ' WHERE prefix = ?' : '';
    const pBind = limitPrefix ? [limitPrefix] : [];

    const [resRoutes, resProbes, resHourly, resCounts, resLive] = await dbBatch(env, [
        dbStmt(env, `SELECT ${STATUS_CARD_SELECT} FROM routes WHERE monitor_enabled = 1${andPrefix} ORDER BY sort_order ASC, prefix ASC`, ...pBind),
        dbStmt(env, `SELECT prefix, ok, ms, status, ts, ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY ts DESC) AS rn FROM emby_probes WHERE ts BETWEEN ? AND ?${andPrefix} ORDER BY prefix ASC, ts DESC`, now - 3600, now, ...pBind),
        dbStmt(env, `SELECT prefix,
            SUM(CASE WHEN hour_ts >= ?1 THEN ok_count ELSE 0 END) AS ok24, SUM(CASE WHEN hour_ts >= ?1 THEN ok_count + fail_count ELSE 0 END) AS total24,
            SUM(CASE WHEN hour_ts >= ?2 THEN ok_count ELSE 0 END) AS ok7d, SUM(CASE WHEN hour_ts >= ?2 THEN ok_count + fail_count ELSE 0 END) AS total7d,
            SUM(ok_count) AS ok30d, SUM(ok_count + fail_count) AS total30d
            FROM emby_probe_hourly WHERE hour_ts >= ?3 AND hour_ts < ?4${andPrefix} GROUP BY prefix`,
            now - 86400, now - 7 * 86400, now - 30 * 86400, currentHourStart, ...pBind),
        dbStmt(env, `SELECT prefix, day, ${COUNT_COLS}, ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY day DESC) AS rn FROM emby_media_counts WHERE day <= ?1 AND day >= date(?1, '-14 days')${andPrefix}`, today, ...pBind),
        dbStmt(env, `SELECT prefix, ${COUNT_COLS}, updated_at FROM emby_media_counts_live${wherePrefix}`, ...pBind),
    ]);

    const routes = resRoutes.results || [];
    if (!routes.length) return { routes: [], cards: [] };

    const lastProbeBy = new Map(), ecgBy = new Map(), latestCountsBy = new Map(), prevCountsBy = new Map(), trendBy = new Map();
    const agg24By = new Map(), agg7dBy = new Map(), agg30dBy = new Map();

    for (const p of (resProbes.results || [])) {
        if (p.rn === 1) lastProbeBy.set(p.prefix, p);
        if (p.rn <= 60) pushTo(ecgBy, p.prefix, p);
    }
    for (const [map, key] of [[agg24By, '24'], [agg7dBy, '7d'], [agg30dBy, '30d']]) {
        for (const r of (resHourly.results || [])) map.set(r.prefix, { ok_count: r['ok' + key] | 0, total: r['total' + key] | 0 });
        for (const p of (resProbes.results || [])) {
            if (p.ts < currentHourStart) continue;
            let agg = map.get(p.prefix);
            if (!agg) map.set(p.prefix, (agg = { ok_count: 0, total: 0 }));
            agg.total++;
            if (p.ok) agg.ok_count++;
        }
    }
    for (const c of (resCounts.results || [])) {
        if (c.rn === 1) latestCountsBy.set(c.prefix, c);
        else if (c.rn === 2) prevCountsBy.set(c.prefix, c);
        if (c.rn <= 14) pushTo(trendBy, c.prefix, countsTotal(c));
    }
    for (const c of (resLive?.results || [])) latestCountsBy.set(c.prefix, c);

    const cards = buildStatusCards(routes, { lastProbeBy, ecgBy, agg24By, agg7dBy, agg30dBy, latestCountsBy, prevCountsBy, trendBy });
    if (opts.liveRefresh && opts.ctx?.waitUntil) {
        const due = cards.filter(c => !c.counts?.updated_at || now - c.counts.updated_at >= 60);
        if (due.length) {
            const start = Math.floor(now / 60) % due.length;
            opts.ctx.waitUntil(refreshLiveCounts(env, Array.from({ length: Math.min(6, due.length) }, (_, i) => due[(start + i) % due.length].prefix)));
        }
    }
    return { routes, cards };
}
