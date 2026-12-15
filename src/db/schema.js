import { dbRun, dbFirst, dbAll, dbStmt, dbBatch } from './helpers.js';
import { DEFAULT_OPTIMIZED_DOMAINS } from '../routing/validate.js';
import { DEFAULT_MANUAL_REDIRECT_DOMAINS, MANUAL_REDIRECT_DOMAINS_KEY } from '../routing/validate.js';
import { SCHEMA_VERSION_KEY } from './kv.js';

let _schemaReady = false;
let _retryAt = 0;
const RETRY_COOLDOWN_MS = 30000;
export const SCHEMA_VERSION = 7;
export { SCHEMA_VERSION_KEY };

export function __resetSchemaReadyForTest() { _schemaReady = false; _retryAt = 0; }

async function addColumns(env, table, cols) {
    for (const col of cols) {
        try { await env.DB.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch {}
    }
}

export async function ensureSchema(env) {
    if (_schemaReady || !env.DB || Date.now() < _retryAt) return;
    try {
        let storedVersion = null;
        try {
            const row = await dbFirst(env, `SELECT v FROM kv_config WHERE k = ?`, SCHEMA_VERSION_KEY);
            storedVersion = row ? row.v : null;
        } catch { storedVersion = null; }
        if (storedVersion === String(SCHEMA_VERSION)) {
            _schemaReady = true;
            return;
        }

        const tables = [
            `CREATE TABLE IF NOT EXISTS routes (prefix TEXT PRIMARY KEY, target TEXT NOT NULL)`,
            `CREATE TABLE IF NOT EXISTS request_stats (prefix TEXT, date TEXT, count INTEGER DEFAULT 0, PRIMARY KEY(prefix, date))`,
            `CREATE TABLE IF NOT EXISTS visitor_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, prefix TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, ip TEXT, country TEXT, ua TEXT)`,
            `CREATE TABLE IF NOT EXISTS kv_config (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
            `CREATE TABLE IF NOT EXISTS optimized_domains (id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL UNIQUE, note TEXT DEFAULT '', builtin INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1, last_ms INTEGER DEFAULT -1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
            `CREATE TABLE IF NOT EXISTS dns_config (id INTEGER PRIMARY KEY CHECK (id = 1), cf_api_token TEXT DEFAULT '', cf_zone_id TEXT DEFAULT '', record_name TEXT DEFAULT '', ttl INTEGER DEFAULT 60)`,
            `CREATE TABLE IF NOT EXISTS emby_probe_state (prefix TEXT PRIMARY KEY, first_fail_at INTEGER DEFAULT 0, last_alert_at INTEGER DEFAULT 0, alert_kind TEXT DEFAULT 'none')`,
            `CREATE TABLE IF NOT EXISTS emby_media_counts (prefix TEXT NOT NULL, day TEXT NOT NULL, movies INTEGER DEFAULT 0, series INTEGER DEFAULT 0, episodes INTEGER DEFAULT 0, artists INTEGER DEFAULT 0, albums INTEGER DEFAULT 0, songs INTEGER DEFAULT 0, music_videos INTEGER DEFAULT 0, box_sets INTEGER DEFAULT 0, books INTEGER DEFAULT 0, PRIMARY KEY(prefix, day))`,
            `CREATE TABLE IF NOT EXISTS emby_media_counts_live (prefix TEXT PRIMARY KEY, movies INTEGER DEFAULT 0, series INTEGER DEFAULT 0, episodes INTEGER DEFAULT 0, artists INTEGER DEFAULT 0, albums INTEGER DEFAULT 0, songs INTEGER DEFAULT 0, music_videos INTEGER DEFAULT 0, box_sets INTEGER DEFAULT 0, books INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, last_scan_end INTEGER DEFAULT 0)`,
            `CREATE INDEX IF NOT EXISTS idx_visitor_logs_prefix ON visitor_logs(prefix)`,
            `CREATE INDEX IF NOT EXISTS idx_emby_media_counts_day ON emby_media_counts(day)`,
            `CREATE TABLE IF NOT EXISTS route_bandwidth_today (prefix TEXT NOT NULL, day TEXT NOT NULL, bytes INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, PRIMARY KEY(prefix, day))`,
            `CREATE TABLE IF NOT EXISTS auth_rl (ip TEXT NOT NULL, win INTEGER NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY(ip, win))`,
            `CREATE TABLE IF NOT EXISTS ip_bans (ip TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT DEFAULT '')`,
            `CREATE TABLE IF NOT EXISTS scan_rl (ip TEXT NOT NULL, win INTEGER NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY(ip, win))`,
            `CREATE TABLE IF NOT EXISTS viewers (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, enabled INTEGER DEFAULT 1, created_at INTEGER DEFAULT 0)`,
            `CREATE TABLE IF NOT EXISTS viewer_access (viewer_id TEXT NOT NULL, prefix TEXT NOT NULL, quota INTEGER DEFAULT 1, hidden_libraries TEXT DEFAULT '[]', PRIMARY KEY(viewer_id, prefix))`,
            `CREATE TABLE IF NOT EXISTS viewer_tokens (token_hash TEXT PRIMARY KEY, viewer_id TEXT NOT NULL, prefix TEXT NOT NULL, device_id TEXT DEFAULT '', created_at INTEGER DEFAULT 0)`,
            `CREATE INDEX IF NOT EXISTS idx_viewer_tokens_viewer ON viewer_tokens(viewer_id)`,
            `CREATE TABLE IF NOT EXISTS viewer_device_sessions (prefix TEXT NOT NULL, device_id TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY(prefix, device_id))`,
            `DROP TABLE IF EXISTS viewer_upstream`,
            `CREATE TABLE IF NOT EXISTS watch_state (viewer_id TEXT NOT NULL, prefix TEXT NOT NULL, item_id TEXT NOT NULL, item_type TEXT DEFAULT '', series_id TEXT DEFAULT '', parent_index INTEGER DEFAULT 0, index_number INTEGER DEFAULT 0, position_ticks INTEGER DEFAULT 0, runtime_ticks INTEGER DEFAULT 0, played INTEGER DEFAULT 0, is_favorite INTEGER DEFAULT 0, last_played INTEGER DEFAULT 0, PRIMARY KEY(viewer_id, prefix, item_id))`,
            `CREATE TABLE IF NOT EXISTS playback_slots (viewer_id TEXT NOT NULL, prefix TEXT NOT NULL, device_id TEXT NOT NULL, item_id TEXT DEFAULT '', heartbeat_at INTEGER NOT NULL, PRIMARY KEY(viewer_id, prefix, device_id))`,
        ];
        for (const sql of tables) await env.DB.exec(sql);

        await addColumns(env, 'visitor_logs', [`colo TEXT DEFAULT ''`]);
        await addColumns(env, 'routes', [
            `mode TEXT DEFAULT 'off'`, `remark TEXT DEFAULT ''`, `group_name TEXT DEFAULT ''`,
            `last_play TEXT DEFAULT ''`, `icon TEXT DEFAULT ''`, `cache_img TEXT DEFAULT 'on'`,
            `sort_order INTEGER DEFAULT 0`, `custom_headers TEXT DEFAULT ''`, `backend_url TEXT DEFAULT ''`,
            `keepalive_days INTEGER DEFAULT 0`, `keepalive_last_played_at INTEGER DEFAULT 0`,
            `keepalive_last_reminded_at INTEGER DEFAULT 0`, `show_on_status INTEGER DEFAULT 0`,
            `public_alias TEXT DEFAULT ''`, `media_counts_auto_auth INTEGER DEFAULT 0`,
            `emby_auth_cache TEXT DEFAULT ''`, `emby_auth_seen_at INTEGER DEFAULT 0`,
            `emby_auth_used_at INTEGER DEFAULT 0`, `emby_username TEXT DEFAULT ''`,
            `emby_password_enc TEXT DEFAULT ''`, `monitor_enabled INTEGER DEFAULT 1`,
            `max_concurrent INTEGER DEFAULT 0`, `viewers_enabled INTEGER DEFAULT 0`,
        ]);
        await addColumns(env, 'watch_state', [`resume_hidden INTEGER DEFAULT 0`]);

        const extraCols = ['artists', 'albums', 'songs', 'music_videos', 'box_sets', 'books'].map(c => `${c} INTEGER DEFAULT 0`);
        await addColumns(env, 'emby_media_counts', extraCols);
        await addColumns(env, 'emby_media_counts_live', extraCols);

        const probeRecreate = async (table, createSql, indexSql, probeCol) => {
            try { await dbAll(env, `SELECT ${probeCol} FROM ${table} LIMIT 0`); }
            catch (e) { if (/no such column|no such table/i.test(e.message || '')) try { await env.DB.exec(`DROP TABLE IF EXISTS ${table}`); } catch {} }
            await env.DB.exec(createSql);
            if (indexSql) await env.DB.exec(indexSql);
        };
        await probeRecreate(
            'emby_probes',
            `CREATE TABLE IF NOT EXISTS emby_probes (prefix TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, status INTEGER DEFAULT 0, PRIMARY KEY(prefix, ts))`,
            `CREATE INDEX IF NOT EXISTS idx_emby_probes_prefix_ts ON emby_probes(prefix, ts)`, 'ms'
        );
        await probeRecreate(
            'emby_probe_hourly',
            `CREATE TABLE IF NOT EXISTS emby_probe_hourly (prefix TEXT NOT NULL, hour_ts INTEGER NOT NULL, ok_count INTEGER NOT NULL, fail_count INTEGER NOT NULL, avg_ms INTEGER NOT NULL, p95_ms INTEGER NOT NULL, PRIMARY KEY(prefix, hour_ts))`,
            null, 'hour_ts'
        );

        await dbBatch(env, DEFAULT_OPTIMIZED_DOMAINS.map(d =>
            dbStmt(env, `INSERT OR IGNORE INTO optimized_domains (domain, note, builtin, enabled) VALUES (?, ?, 1, 1)`, d.domain, d.note)
        ));
        await dbRun(env, `UPDATE optimized_domains SET note = 'vps789' WHERE builtin = 1 AND note LIKE 'vps789·%'`);

        const existing = await dbFirst(env, `SELECT v FROM kv_config WHERE k = '${MANUAL_REDIRECT_DOMAINS_KEY}'`);
        if (!existing) {
            await dbRun(env, `INSERT INTO kv_config (k, v) VALUES ('${MANUAL_REDIRECT_DOMAINS_KEY}', ?)`, DEFAULT_MANUAL_REDIRECT_DOMAINS.join('\n'));
        }

        await dbRun(env, `INSERT OR REPLACE INTO kv_config (k, v, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`, SCHEMA_VERSION_KEY, String(SCHEMA_VERSION));
        _schemaReady = true;
    } catch (e) {
        console.log('ensureSchema error:', e.message);
        _retryAt = Date.now() + RETRY_COOLDOWN_MS;
    }
}
