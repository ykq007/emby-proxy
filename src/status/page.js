import { beijingDayStr } from '../util/clock.js';
import { refreshLiveCounts } from '../emby/counts.js';
import { countsShape, countsDelta, countsTotal } from '../emby/media-counts.js';
import { routeName, STATUS_CARD_SELECT } from '../routing/route.js';
import { dbStmt, dbBatch } from '../db/helpers.js';

// 把路由 + 按 prefix 索引的聚合切片拼成面板卡片（/api/status/probes 的 cards[]）。
function buildStatusCards(routes, slices) {
    return routes.map(route => {
        const prefix = route.prefix;
        const lastProbe = slices.lastProbeBy.get(prefix) || null;
        const ecg = slices.ecgBy.get(prefix) || [];
        const raw24 = slices.agg24By.get(prefix) || null;
        const hourly7 = slices.agg7dBy.get(prefix) || null;
        const hourly30 = slices.agg30dBy.get(prefix) || null;
        const todayCounts = slices.latestCountsBy.get(prefix) || null;
        const yesterdayCounts = todayCounts ? (slices.prevCountsBy.get(prefix) || null) : null;
        const total24 = (raw24 && raw24.total) | 0;
        const ok24 = (raw24 && raw24.ok_count) | 0;
        const total7d = (hourly7 && hourly7.total) | 0;
        const ok7d = (hourly7 && hourly7.ok_count) | 0;
        const total30d = (hourly30 && hourly30.total) | 0;
        const ok30d = (hourly30 && hourly30.ok_count) | 0;
        const ok = !!(lastProbe && lastProbe.ok);

        return {
            prefix,
            name: routeName(route),
            icon: route.icon || '',
            ok,
            latest_ms: lastProbe ? (lastProbe.ms | 0) : 0,
            latest_ts: lastProbe ? lastProbe.ts : 0,
            avail_24h: total24 > 0 ? (ok24 / total24) : null,
            avail_7d: total7d > 0 ? (ok7d / total7d) : null,
            avail_30d: total30d > 0 ? (ok30d / total30d) : null,
            history: ecg.map(p => ({ ok: p.ok, ms: p.ms | 0 })).reverse(),
            trend: (slices.trendBy.get(prefix) || []).slice().reverse(),
            counts: countsShape(todayCounts),
            counts_delta: countsDelta(todayCounts, yesterdayCounts),
            show_counts: true,
        };
    });
}

export async function loadStatusData(env, opts) {
    opts = opts || {};
    const limitPrefix = opts.prefix || null;

    const now = Math.floor(Date.now() / 1000);
    const since24 = now - 24 * 3600;
    const since7d = now - 7 * 86400;
    const since30d = now - 30 * 86400;
    const since60 = now - 60 * 60;
    const currentHourStart = Math.floor(now / 3600) * 3600;
    const today = beijingDayStr();

    const routesWhere = limitPrefix
        ? `WHERE monitor_enabled = 1 AND prefix = ?`
        : `WHERE monitor_enabled = 1`;
    const probeFilter = limitPrefix ? ` AND prefix = ?` : '';

    // 5 aggregate statements, submitted concurrently via D1 batch. No N+1.
    const stmtRoutes = limitPrefix
        ? dbStmt(env, `SELECT ${STATUS_CARD_SELECT}
                          FROM routes ${routesWhere} ORDER BY sort_order ASC, prefix ASC`, limitPrefix)
        : dbStmt(env, `SELECT ${STATUS_CARD_SELECT}
                          FROM routes ${routesWhere} ORDER BY sort_order ASC, prefix ASC`);
    // last 60 min of probes; rn=1 → lastProbe, rn<=60 → ECG history
    const stmtProbes = limitPrefix
        ? dbStmt(env, `SELECT prefix, ok, ms, status, ts,
                                 ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY ts DESC) AS rn
                          FROM emby_probes WHERE ts BETWEEN ? AND ?${probeFilter}
                          ORDER BY prefix ASC, ts DESC`, since60, now, limitPrefix)
        : dbStmt(env, `SELECT prefix, ok, ms, status, ts,
                                 ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY ts DESC) AS rn
                          FROM emby_probes WHERE ts BETWEEN ? AND ?
                          ORDER BY prefix ASC, ts DESC`, since60, now);
    // 24h 可用率改为读取已维护的小时汇总表（emby_probe_hourly），而不是扫描原始 emby_probes。
    // 原实现每次页面加载都要 COUNT(*) 全表(~67k 行/次)，一天下来轻松突破 D1 免费额度的 5M rows_read。
    // 汇总表按小时预聚合，行数是原来的 1/60，与 7d/30d 的查询方式保持一致。
    // 一次扫描出 24h/7d/30d 三个窗口（条件 SUM），原先三条语句各扫全表一遍，是 D1 rows_read 大头。
    const hourlySql = `SELECT prefix,
                              SUM(CASE WHEN hour_ts >= ?1 THEN ok_count ELSE 0 END) AS ok24,
                              SUM(CASE WHEN hour_ts >= ?1 THEN ok_count + fail_count ELSE 0 END) AS total24,
                              SUM(CASE WHEN hour_ts >= ?2 THEN ok_count ELSE 0 END) AS ok7d,
                              SUM(CASE WHEN hour_ts >= ?2 THEN ok_count + fail_count ELSE 0 END) AS total7d,
                              SUM(ok_count) AS ok30d, SUM(ok_count) + SUM(fail_count) AS total30d
                         FROM emby_probe_hourly WHERE hour_ts >= ?3 AND hour_ts < ?4${probeFilter} GROUP BY prefix`;
    const stmtHourly = limitPrefix
        ? dbStmt(env, hourlySql, since24, since7d, since30d, currentHourStart, limitPrefix)
        : dbStmt(env, hourlySql, since24, since7d, since30d, currentHourStart);
    // media counts: top-2 days per prefix; rn=1 → latest, rn=2 → previous
    const stmtCounts = limitPrefix
        ? dbStmt(env, `SELECT prefix, day, movies, series, episodes, artists, albums, songs, music_videos, box_sets, books,
                                 ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY day DESC) AS rn
                          FROM emby_media_counts WHERE day <= ?1 AND day >= date(?1, '-14 days')${probeFilter}`, today, limitPrefix)
        : dbStmt(env, `SELECT prefix, day, movies, series, episodes, artists, albums, songs, music_videos, box_sets, books,
                                 ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY day DESC) AS rn
                          FROM emby_media_counts WHERE day <= ?1 AND day >= date(?1, '-14 days')`, today);

    const stmtLive = limitPrefix
        ? dbStmt(env, `SELECT prefix, movies, series, episodes, artists, albums, songs, music_videos, box_sets, books, updated_at FROM emby_media_counts_live WHERE prefix = ?`, limitPrefix)
        : dbStmt(env, `SELECT prefix, movies, series, episodes, artists, albums, songs, music_videos, box_sets, books, updated_at FROM emby_media_counts_live`);

    const [resRoutes, resProbes, resHourly, resCounts, resLive] =
        await dbBatch(env, [stmtRoutes, stmtProbes, stmtHourly, stmtCounts, stmtLive]);
    const hourlyRows = resHourly.results || [];

    const routes = resRoutes.results || [];
    if (!routes.length) return { routes: [], cards: [] };

    // index aggregates by prefix
    const lastProbeBy = new Map();
    const ecgBy = new Map();
    for (const p of (resProbes.results || [])) {
        if (p.rn === 1) lastProbeBy.set(p.prefix, p);
        if (p.rn <= 60) {
            let arr = ecgBy.get(p.prefix);
            if (!arr) { arr = []; ecgBy.set(p.prefix, arr); }
            arr.push(p);
        }
    }
    // Add the current partial hour to ALL windows, once. Historical buckets
    // never overlap this raw slice, even if the wall clock moves backwards.
    const agg24By = new Map(), agg7dBy = new Map(), agg30dBy = new Map();
    for (const [map, key] of [[agg24By, '24'], [agg7dBy, '7d'], [agg30dBy, '30d']]) {
        for (const r of hourlyRows) map.set(r.prefix, { ok_count: r['ok' + key] | 0, total: r['total' + key] | 0 });
        for (const p of (resProbes.results || [])) {
            if (p.ts < currentHourStart) continue;
            if (!map.has(p.prefix)) map.set(p.prefix, { ok_count: 0, total: 0 });
            const agg = map.get(p.prefix);
            agg.total++;
            if (p.ok) agg.ok_count++;
        }
    }
    // Fallback: 今日还没抓到(跨日窗口 / 外部 cron 未跑 / token 临时挂)时,回退到最近一天已有的计数,
    // 保持 /status 永远不空白; delta 以"最近一天"对比"再前一天"。
    const latestCountsBy = new Map();
    const prevCountsBy = new Map();
    // 入库趋势：复用同一份每日计数(已按 day DESC 返回)，取最近 14 天的总条目数。
    const trendBy = new Map();
    for (const c of (resCounts.results || [])) {
        if (c.rn === 1) latestCountsBy.set(c.prefix, c);
        else if (c.rn === 2) prevCountsBy.set(c.prefix, c);
        if (c.rn <= 14) {
            let arr = trendBy.get(c.prefix);
            if (!arr) { arr = []; trendBy.set(c.prefix, arr); }
            arr.push(countsTotal(c));
        }
    }
    // Live table (per-prefix, updated within minutes of an Emby library scan)
    // overrides the daily "today" snapshot so dashboard shows near-real-time numbers.
    // The daily table is still the baseline for yesterday delta.
    for (const c of (resLive?.results || [])) {
        latestCountsBy.set(c.prefix, { prefix: c.prefix, movies: c.movies, series: c.series, episodes: c.episodes, artists: c.artists, albums: c.albums, songs: c.songs, music_videos: c.music_videos, box_sets: c.box_sets, books: c.books, updated_at: c.updated_at });
    }

    const cards = buildStatusCards(routes, {
        lastProbeBy, ecgBy, agg24By, agg7dBy, agg30dBy, latestCountsBy, prevCountsBy, trendBy,
    });
    // Reuse the five-query snapshot. Rotate stale candidates so unavailable
    // credentials on one node cannot monopolise the background refresh.
    if (opts.liveRefresh && opts.ctx?.waitUntil) {
        const due = cards.filter(c => !c.counts?.updated_at || now - c.counts.updated_at >= 60);
        if (due.length) {
            const start = Math.floor(now / 60) % due.length;
            const batch = Array.from({ length: Math.min(6, due.length) }, (_, i) => due[(start + i) % due.length].prefix);
            opts.ctx.waitUntil(refreshLiveCounts(env, batch));
        }
    }
    return { routes, cards };
}

// 公开 /status 页与缓存包装已移除（节点状态只在管理面板展示）。
// 仅保留 loadStatusData（管理端 /api/status/probes 使用）。
