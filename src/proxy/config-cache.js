import { MANUAL_REDIRECT_DOMAINS_KEY, parseManualRedirectDomains } from '../routing/validate.js';
import { HOT_PATH_SELECT } from '../routing/route.js';
import { dbStmt, dbBatch } from '../db/helpers.js';
import { SCHEMA_VERSION_KEY, COUNTRY_ALLOWLIST_KEY, HOTLINK_ALLOW_HOSTS_KEY, countryAllowlistCodec, hotlinkHostsCodec } from '../db/kv.js';

const TTL_MS = 60000;
const FAIL_RETRY_MS = 10000;
const SNAPSHOT_URL = 'https://emby-proxy.internal/__config_snapshot__';
const SNAPSHOT_REFRESH_MS = 5 * 60000;
const JOIN_LIMIT_MS = 3000;
let states = new WeakMap(), revision = 0, testSeed = null;

const emptyConfig = (extra = {}) => ({
    routesMap: new Map(), countrySet: null, hotlinkSet: null, manualRedirectSet: new Set(), schemaVersion: null, ok: true, ...extra,
});

function buildConfig(routeRows, kvByKey) {
    const routesMap = new Map();
    for (const r of (routeRows || [])) if (r?.prefix) routesMap.set(r.prefix, r);
    return {
        routesMap,
        countrySet: countryAllowlistCodec.parse(kvByKey.get(COUNTRY_ALLOWLIST_KEY)),
        hotlinkSet: hotlinkHostsCodec.parse(kvByKey.get(HOTLINK_ALLOW_HOSTS_KEY)),
        manualRedirectSet: new Set(parseManualRedirectDomains(kvByKey.get(MANUAL_REDIRECT_DOMAINS_KEY) || '')),
        schemaVersion: kvByKey.has(SCHEMA_VERSION_KEY) ? kvByKey.get(SCHEMA_VERSION_KEY) : null,
        ok: true,
    };
}

const snapshotCache = () => { try { return (typeof caches !== 'undefined' && caches.default) || null; } catch { return null; } };

async function saveSnapshot(state, routeRows, kvByKey, now) {
    const cache = snapshotCache();
    if (!cache) return;
    const body = JSON.stringify({ routes: routeRows, kv: [...kvByKey] });
    const next = { body, savedAt: now };
    if (state.writer && now - state.writer.started < 30000) {
        if (state.snapshotBody !== body || now - (state.snapshotAt || 0) >= SNAPSHOT_REFRESH_MS) state.writer.next = next;
        return;
    }
    if (state.snapshotBody === body && now - (state.snapshotAt || 0) < SNAPSHOT_REFRESH_MS) return;

    const writer = { started: now, next };
    state.writer = writer;
    try {
        while (writer.next) {
            const job = writer.next; writer.next = null;
            await cache.put(SNAPSHOT_URL, new Response(job.body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } }));
            if (state.writer !== writer) break;
            state.snapshotBody = job.body; state.snapshotAt = job.savedAt;
        }
    } catch {} finally { if (state.writer === writer) state.writer = null; }
}

async function loadSnapshot() {
    const cache = snapshotCache();
    if (!cache) return null;
    try {
        const res = await cache.match(SNAPSHOT_URL);
        if (!res) return null;
        const { routes, kv } = await res.json();
        return buildConfig(routes, new Map(kv));
    } catch { return null; }
}

export async function getConfig(env, ctx) {
    if (testSeed) return { config: testSeed, cacheHit: true, loadMs: 0 };
    if (!env?.DB) return { config: emptyConfig({ ok: false }), cacheHit: false, loadMs: 0 };
    let state = states.get(env.DB);
    if (!state) states.set(env.DB, (state = {}));
    if (state.revision === revision && Date.now() - state.loadedAt < TTL_MS) return { config: state.data, cacheHit: true, loadMs: 0 };

    const active = state.pending;
    if (active?.revision === revision) {
        let timer;
        try {
            const result = await Promise.race([active.result, new Promise(r => { timer = setTimeout(() => r(null), JOIN_LIMIT_MS); })]);
            if (result && active.revision === revision) return result;
        } finally { clearTimeout(timer); }
        if (state.pending === active) state.pending = null;
        return getConfig(env, ctx);
    }

    const flight = { revision };
    state.pending = flight;
    flight.result = refresh(env, state, flight, ctx).finally(() => { if (state.pending === flight) state.pending = null; });
    ctx?.waitUntil?.(flight.result);
    return flight.result;
}

async function refresh(env, state, flight, ctx) {
    const current = () => state.pending === flight && flight.revision === revision;
    const t0 = Date.now();
    try {
        const [routesResult, kvResult] = await dbBatch(env, [
            dbStmt(env, `SELECT ${HOT_PATH_SELECT} FROM routes`),
            dbStmt(env, `SELECT k, v FROM kv_config WHERE k IN (?, ?, ?, ?)`,
                COUNTRY_ALLOWLIST_KEY, HOTLINK_ALLOW_HOSTS_KEY, MANUAL_REDIRECT_DOMAINS_KEY, SCHEMA_VERSION_KEY),
        ]);
        const routeRows = (routesResult?.results || []).filter(r => r?.prefix);
        const kvByKey = new Map((kvResult?.results || []).filter(r => r && r.k !== undefined).map(r => [r.k, r.v]));
        const config = buildConfig(routeRows, kvByKey);
        const loadedAt = Date.now();
        if (current()) {
            state.data = config; state.revision = revision; state.loadedAt = loadedAt;
            const saved = saveSnapshot(state, routeRows, kvByKey, loadedAt);
            if (ctx?.waitUntil) ctx.waitUntil(saved); else await saved;
        }
        return { config, cacheHit: false, loadMs: loadedAt - t0 };
    } catch (e) {
        const fallback = state.data || await loadSnapshot();
        if (fallback) {
            if (current()) { state.data = fallback; state.revision = revision; state.loadedAt = Date.now() - TTL_MS + FAIL_RETRY_MS; }
            return { config: fallback, cacheHit: false, stale: true, loadMs: Date.now() - t0 };
        }
        return { config: emptyConfig({ ok: false, error: e }), cacheHit: false, loadMs: Date.now() - t0 };
    }
}

export function invalidateConfigCache() { revision++; testSeed = null; }
export function __resetConfigCache() { invalidateConfigCache(); states = new WeakMap(); }
export function __setConfigForTest(overrides = {}) { testSeed = emptyConfig(overrides); }
