import { dbFirst, dbStmt, dbBatch } from '../db/helpers.js';
import { beijingDayStr } from '../util/clock.js';
import { probeTargetFor } from '../probes/probe.js';
import { getRecentUa, getEmbyToken, DEFAULT_EMBY_UA } from './client.js';
import { fetchItemCountsFromEmby, fetchLibraryScanLastEndFromEmby } from './client.js';
import { MEDIA_COUNTS_REFRESH_SELECT, clearEmbyAuthCache, touchEmbyAuthUsedStmt } from '../routing/route.js';

export const MEDIA_COUNT_FIELDS = [
    'movies', 'series', 'episodes', 'artists', 'albums',
    'songs', 'music_videos', 'box_sets', 'books',
];
const EMBY_COUNT_KEYS = {
    movies: 'MovieCount', series: 'SeriesCount', episodes: 'EpisodeCount',
    artists: 'ArtistCount', albums: 'AlbumCount', songs: 'SongCount',
    music_videos: 'MusicVideoCount', box_sets: 'BoxSetCount', books: 'BookCount',
};

export function mapItemCounts(data) {
    if (!data) return null;
    const out = {};
    for (const f of MEDIA_COUNT_FIELDS) out[f] = Number(data[EMBY_COUNT_KEYS[f]] || 0) | 0;
    return out;
}
export function countsShape(row) {
    if (!row) return null;
    const out = {};
    for (const f of MEDIA_COUNT_FIELDS) out[f] = row[f] | 0;
    out.updated_at = row.updated_at | 0;
    return out;
}
export function countsTotal(row) { return MEDIA_COUNT_FIELDS.reduce((s, f) => s + (row[f] | 0), 0); }
export function countsDelta(today, yesterday) {
    if (!today || !yesterday) return null;
    const out = {};
    for (const f of MEDIA_COUNT_FIELDS) out[f] = (today[f] | 0) - (yesterday[f] | 0);
    return out;
}

const FORCE_REFRESH_INTERVAL = 6 * 3600;
const COUNT_COLS = MEDIA_COUNT_FIELDS.join(', ');
const COUNT_PH = MEDIA_COUNT_FIELDS.map(() => '?').join(',');
const COUNT_SET = MEDIA_COUNT_FIELDS.map(f => `${f}=excluded.${f}`).join(', ');
const REFRESH_INFLIGHT = new Set();

const clearAuthCache = (env, prefix) => clearEmbyAuthCache(env, prefix).catch(() => {});

async function resolveCountsForRoute(env, route, now, opts) {
    const base = probeTargetFor(route.target);
    if (!base) return { skip: true };
    const ua = (await getRecentUa(env, route.prefix)) || DEFAULT_EMBY_UA;
    let auth = await getEmbyToken(env, route, base, { ua, now });
    if (!auth || auth.unauthorized) {
        if (auth?.unauthorized) { await clearAuthCache(env, route.prefix); return { unauthorized: true }; }
        return { skip: true };
    }
    const relogin = async () => {
        const next = await getEmbyToken(env, route, base, { ua, now, forceLogin: true });
        if (!next || next.unauthorized) { await clearAuthCache(env, route.prefix); return next?.unauthorized ? { unauthorized: true } : { skip: true }; }
        auth = next;
        return null;
    };

    let scanEnd = 0;
    if (opts?.scanGate) {
        const live = await dbFirst(env, `SELECT updated_at, last_scan_end FROM emby_media_counts_live WHERE prefix=?`, route.prefix);
        const lastScanEnd = live ? (live.last_scan_end | 0) : 0;
        scanEnd = await fetchLibraryScanLastEndFromEmby(base, auth.token, route.custom_headers, route.prefix, ua);
        if (scanEnd === -1) {
            const fail = await relogin();
            if (fail) return fail;
            scanEnd = Math.max(0, await fetchLibraryScanLastEndFromEmby(base, auth.token, route.custom_headers, route.prefix, ua));
        }
        if (!(scanEnd > 0 && scanEnd > lastScanEnd) && (now - (live?.updated_at | 0)) < FORCE_REFRESH_INTERVAL) {
            return { skip: true, scanEnd: scanEnd > 0 ? scanEnd : lastScanEnd };
        }
    }

    let counts = await fetchItemCountsFromEmby(base, auth.token, route.custom_headers, route.prefix, ua);
    if (counts?.unauthorized) {
        const fail = await relogin();
        if (fail) return fail;
        counts = await fetchItemCountsFromEmby(base, auth.token, route.custom_headers, route.prefix, ua);
    }
    if (!counts) return { skip: true };
    if (counts.unauthorized) { await clearAuthCache(env, route.prefix); return { unauthorized: true }; }
    return { counts, scanEnd };
}

function buildCountWrites(env, route, counts, now, scanEnd) {
    const vals = MEDIA_COUNT_FIELDS.map(f => counts[f]);
    return [
        dbStmt(env, `INSERT INTO emby_media_counts_live(prefix, ${COUNT_COLS}, updated_at, last_scan_end) VALUES(?,${COUNT_PH},?,?) ON CONFLICT(prefix) DO UPDATE SET ${COUNT_SET}, updated_at=excluded.updated_at, last_scan_end=excluded.last_scan_end`, route.prefix, ...vals, now, scanEnd | 0),
        dbStmt(env, `INSERT OR REPLACE INTO emby_media_counts(prefix, day, ${COUNT_COLS}) VALUES(?,?,${COUNT_PH})`, route.prefix, beijingDayStr(), ...vals),
        touchEmbyAuthUsedStmt(env, route.prefix, now),
    ];
}

export async function maybeFetchMediaCounts(env, routes, now) {
    const writes = [];
    let updated = 0;
    for (const r of routes) {
        const res = await resolveCountsForRoute(env, r, now, { scanGate: true });
        if (res?.counts) { writes.push(...buildCountWrites(env, r, res.counts, now, res.scanEnd || 0)); updated++; }
    }
    if (writes.length) await dbBatch(env, writes);
    return updated;
}

export async function refreshLiveCounts(env, prefixes) {
    for (const prefix of (Array.isArray(prefixes) ? prefixes : [])) {
        try {
            const route = await dbFirst(env, `SELECT ${MEDIA_COUNTS_REFRESH_SELECT} FROM routes WHERE prefix = ?`, prefix);
            if (route) await getCountsLive(env, route, null, { ttl: 60 });
        } catch {}
    }
}

export async function getCountsLive(env, route, ctx, opts) {
    const ttl = opts?.ttl || 60;
    const now = Math.floor(Date.now() / 1000);
    const readLive = () => dbFirst(env, `SELECT prefix, ${COUNT_COLS}, updated_at FROM emby_media_counts_live WHERE prefix = ?`, route.prefix);
    const live = await readLive();
    if (live && now - (live.updated_at | 0) < ttl) return { row: live, stale: false, refreshing: false };

    const doRefresh = async () => {
        if (REFRESH_INFLIGHT.has(route.prefix)) return;
        REFRESH_INFLIGHT.add(route.prefix);
        try {
            const res = await resolveCountsForRoute(env, route, now, { scanGate: false });
            if (res?.counts) {
                const scanEnd = res.scanEnd > 0 ? res.scanEnd : (live?.last_scan_end | 0);
                await dbBatch(env, buildCountWrites(env, route, res.counts, now, scanEnd));
            }
        } catch {} finally { REFRESH_INFLIGHT.delete(route.prefix); }
    };

    if (live && ctx?.waitUntil) {
        ctx.waitUntil(doRefresh());
        return { row: live, stale: true, refreshing: true };
    }
    await doRefresh();
    const fresh = await readLive();
    return { row: fresh || live || null, stale: false, refreshing: false };
}
