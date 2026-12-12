import { dbStmt, dbBatch } from '../db/helpers.js';
import { idleAuthCacheCleanupStmt } from '../routing/route.js';
import { kvGet, kvSetStmt, EMBY_LAST_ROLLUP_TS_KEY } from '../db/kv.js';

const HOUR = 3600;
const RAW_RETENTION_S = 24 * HOUR;
const HOURLY_RETENTION_S = 30 * 86400;
const AUTH_IDLE_S = 7 * 86400;

// Only external heartbeats call this. Recover all completed hours still
// available after a gap; never invent readings for hours without probes.
export async function maybeRollupHourly(env, now) {
    const last = Number(await kvGet(env, EMBY_LAST_ROLLUP_TS_KEY));
    const lastHour = Math.floor(last / HOUR) * HOUR;
    const hour = Math.floor(now / HOUR) * HOUR;
    if (lastHour === hour) return;
    const oldest = hour - HOURLY_RETENTION_S;
    const since = lastHour > oldest && lastHour < hour ? lastHour : oldest;

    // One grouped insert, not a D1 round trip for each missing hour or node.
    // Commit data, retention and cursor together. A failed batch is retryable.
    await dbBatch(env, [
        dbStmt(env, `INSERT OR REPLACE INTO emby_probe_hourly
                        (prefix, hour_ts, ok_count, fail_count, avg_ms, p95_ms)
                    SELECT prefix, ts - ts % 3600, SUM(ok), COUNT(*) - SUM(ok),
                           ROUND(AVG(ms)), MAX(ms)
                      FROM emby_probes
                     WHERE ts >= ? AND ts < ?
                  GROUP BY prefix, ts - ts % 3600`, since, hour),
        dbStmt(env, 'DELETE FROM emby_probes WHERE ts < ?', now - RAW_RETENTION_S),
        dbStmt(env, 'DELETE FROM emby_probe_hourly WHERE hour_ts < ?', oldest),
        idleAuthCacheCleanupStmt(env, now, AUTH_IDLE_S),
        kvSetStmt(env, EMBY_LAST_ROLLUP_TS_KEY, now),
    ]);
}
