import { dbRun, dbStmt, dbBatch } from '../db/helpers.js';
import { invalidateConfigCache } from '../proxy/config-cache.js';

export const HOT_PATH_COLUMNS = Object.freeze([
    'prefix', 'target', 'mode', 'cache_img', 'custom_headers', 'media_counts_auto_auth', 'keepalive_days', 'viewers_enabled',
]);
export const HOT_PATH_SELECT = HOT_PATH_COLUMNS.join(', ');
export const DISPLAY_NAME_COLUMNS = Object.freeze(['prefix', 'public_alias', 'remark']);
export const STATUS_CARD_COLUMNS = Object.freeze(['prefix', 'public_alias', 'remark', 'icon', 'sort_order', 'media_counts_auto_auth']);
export const STATUS_CARD_SELECT = STATUS_CARD_COLUMNS.join(', ');
export const PROBE_COLUMNS = Object.freeze(['prefix', 'target', 'custom_headers']);
export const PROBE_SELECT = PROBE_COLUMNS.join(', ');
export const MEDIA_COUNTS_REFRESH_COLUMNS = Object.freeze(['prefix', 'target', 'custom_headers', 'emby_auth_cache', 'emby_username', 'emby_password_enc']);
export const MEDIA_COUNTS_REFRESH_SELECT = MEDIA_COUNTS_REFRESH_COLUMNS.join(', ');
export const PREFIX_SELECT = 'prefix';
export const ROUTE_CREDS_COLUMNS = Object.freeze(['emby_username', 'emby_password_enc', 'emby_auth_cache']);
export const ROUTE_CREDS_SELECT = ROUTE_CREDS_COLUMNS.join(', ');
export const PREV_ROW_COLUMNS = Object.freeze([
    'sort_order', 'show_on_status', 'public_alias', 'media_counts_auto_auth', 'monitor_enabled',
    'last_play', 'emby_auth_cache', 'emby_auth_seen_at', 'emby_auth_used_at',
    'keepalive_last_played_at', 'keepalive_last_reminded_at', 'emby_username', 'emby_password_enc',
    'max_concurrent', 'viewers_enabled',
]);
export const PREV_ROW_SELECT = PREV_ROW_COLUMNS.join(', ');
export const IMPORT_COLUMNS = Object.freeze([
    'prefix', 'target', 'mode', 'remark', 'group_name', 'last_play', 'icon', 'cache_img', 'sort_order',
    'custom_headers', 'backend_url', 'show_on_status', 'public_alias', 'media_counts_auto_auth',
    'keepalive_days', 'keepalive_last_played_at', 'keepalive_last_reminded_at',
]);
export const UPSERT_COLUMNS = Object.freeze([
    'prefix', 'target', 'mode', 'remark', 'group_name', 'icon', 'cache_img', 'sort_order',
    'custom_headers', 'backend_url', 'show_on_status', 'public_alias', 'media_counts_auto_auth',
    'monitor_enabled', 'last_play', 'emby_auth_cache', 'emby_auth_seen_at', 'emby_auth_used_at',
    'keepalive_days', 'keepalive_last_played_at', 'keepalive_last_reminded_at', 'emby_username', 'emby_password_enc',
    'max_concurrent', 'viewers_enabled',
]);

export const routeName = (route) => (route && (route.public_alias || route.remark || route.prefix)) || '';
export const touchesHotPathColumn = (cols) => !!(cols && cols.length && cols.some(c => HOT_PATH_COLUMNS.includes(c)));

async function insertRouteColumns(env, cols, row) {
    await dbRun(env, `INSERT OR REPLACE INTO routes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map(c => row[c]));
    if (touchesHotPathColumn(cols)) invalidateConfigCache();
}

export async function updateRouteColumns(env, prefix, fields) {
    const cols = Object.keys(fields || {});
    if (!cols.length) return;
    await dbRun(env, `UPDATE routes SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE prefix = ?`, ...cols.map(c => fields[c]), prefix);
    if (touchesHotPathColumn(cols)) invalidateConfigCache();
}

export async function reorderRoutes(env, items) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return;
    await dbBatch(env, list.map(i => dbStmt(env, 'UPDATE routes SET sort_order = ? WHERE prefix = ?', i.sort_order, i.prefix)));
}

export const upsertRoute = (env, row) => insertRouteColumns(env, UPSERT_COLUMNS, row);
export const importRoute = (env, row) => insertRouteColumns(env, IMPORT_COLUMNS, row);
export async function deleteRoute(env, prefix) { await dbRun(env, 'DELETE FROM routes WHERE prefix = ?', prefix); invalidateConfigCache(); }
export const touchKeepalivePlayed = (env, prefix, nowSec) => updateRouteColumns(env, prefix, { keepalive_last_played_at: nowSec, keepalive_last_reminded_at: 0 });
export const touchLastPlay = (env, prefix, nowTime) => updateRouteColumns(env, prefix, { last_play: nowTime });
export const cacheEmbyAuthToken = (env, prefix, encryptedBlob, nowSec) => updateRouteColumns(env, prefix, { emby_auth_cache: encryptedBlob, emby_auth_seen_at: nowSec });
export const clearEmbyAuthCache = (env, prefix) => updateRouteColumns(env, prefix, { emby_auth_cache: '', emby_auth_seen_at: 0 });
export const touchEmbyAuthUsedStmt = (env, prefix, nowSec) => dbStmt(env, 'UPDATE routes SET emby_auth_used_at = ? WHERE prefix = ?', nowSec, prefix);
export const idleAuthCacheCleanupStmt = (env, nowSec, idleSec) =>
    dbStmt(env, `UPDATE routes SET emby_auth_cache = '', emby_auth_seen_at = 0 WHERE emby_auth_cache != '' AND (CASE WHEN emby_auth_used_at > 0 THEN emby_auth_used_at ELSE emby_auth_seen_at END) < ?`, nowSec - idleSec);
