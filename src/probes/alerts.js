import { dbAll, dbStmt, dbBatch } from '../db/helpers.js';
import { idleAuthCacheCleanupStmt } from '../routing/route.js';
import { kvGet, kvSetStmt, EMBY_LAST_ROLLUP_TS_KEY } from '../db/kv.js';

const EMBY_RAW_RETENTION_S = 24 * 3600;
const EMBY_HOURLY_RETENTION_S = 7 * 86400;
const EMBY_HARVEST_IDLE_DROP_S = 7 * 86400;

export async function maybeRollupHourly(env, now) {
    try {
        const lastRaw = await kvGet(env, EMBY_LAST_ROLLUP_TS_KEY);
        const last = lastRaw ? parseInt(lastRaw, 10) || 0 : 0;
        if (Math.floor(now / 3600) <= Math.floor(last / 3600)) return;
        const hourTs = Math.floor(now / 3600) * 3600 - 3600;
        const hourEnd = hourTs + 3600;
        const { results } = await dbAll(env, `
            SELECT prefix,
                   SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) AS ok_count,
                   SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) AS fail_count,
                   AVG(ms) AS avg_ms,
                   MAX(ms) AS max_ms
              FROM emby_probes
             WHERE ts >= ? AND ts < ?
          GROUP BY prefix
        `, hourTs, hourEnd);
        const stmts = (results || []).map(r =>
            dbStmt(env, `INSERT OR REPLACE INTO emby_probe_hourly(prefix, hour_ts, ok_count, fail_count, avg_ms, p95_ms) VALUES(?,?,?,?,?,?)`,
                r.prefix, hourTs, r.ok_count | 0, r.fail_count | 0, Math.round(r.avg_ms || 0), Math.round(r.max_ms || 0))
        );
        stmts.push(dbStmt(env, `DELETE FROM emby_probes WHERE ts < ?`, now - EMBY_RAW_RETENTION_S));
        stmts.push(dbStmt(env, `DELETE FROM emby_probe_hourly WHERE hour_ts < ?`, now - EMBY_HOURLY_RETENTION_S));
        stmts.push(kvSetStmt(env, EMBY_LAST_ROLLUP_TS_KEY, now));
        // 闲置令牌回收
        stmts.push(idleAuthCacheCleanupStmt(env, now, EMBY_HARVEST_IDLE_DROP_S));
        if (stmts.length) await dbBatch(env, stmts);
    } catch (e) {
        console.log('maybeRollupHourly error:', e.message);
    }
}
