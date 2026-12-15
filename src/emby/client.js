import { buildEmbyClientHeaders, buildEmbyLoginHeaders, parseCustomHeadersForProbe, DEFAULT_EMBY_UA } from './headers.js';
import { mapItemCounts } from './counts.js';

export const EMBY_PROBE_UA = DEFAULT_EMBY_UA;
export const normalizeEmbyBase = targetBase => targetBase ? String(targetBase).replace(/\/+$/, '') : '';

export function buildEmbyReadHeaders(token, prefix, ua, customHeadersRaw) {
    return { ...buildEmbyClientHeaders(token, prefix, ua), ...parseCustomHeadersForProbe(customHeadersRaw) };
}

async function fetchEmbyFallback(base, paths, options, consumeBody) {
    const root = normalizeEmbyBase(base);
    const candidates = Array.isArray(paths) ? paths : [paths];
    if (!root || !candidates.length) return null;
    const doFetch = options.fetchImpl || fetch;
    const timeoutMs = options.timeoutMs || 10000;
    try {
        let res = null;
        for (const path of candidates) {
            const ctrl = new AbortController();
            const tmr = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                res = await doFetch(root + path, {
                    method: options.method || 'GET',
                    redirect: 'manual',
                    signal: ctrl.signal,
                    headers: options.headers || {},
                    body: options.body,
                    cf: { cacheTtl: 0 },
                });
            } finally { clearTimeout(tmr); }
            if (res.status === 404 && path !== candidates[candidates.length - 1]) {
                res.body?.cancel().catch(() => {});
                continue;
            }
            break;
        }
        return consumeBody(res);
    } catch { return null; }
}

export function fetchEmbyJsonWithFallback(base, paths, options = {}) {
    return fetchEmbyFallback(base, paths, options, async res => {
        if (!res) return null;
        if (res.status === 401 || res.status === 403) { res.body?.cancel().catch(() => {}); return { unauthorized: true }; }
        if (!res.ok) { res.body?.cancel().catch(() => {}); return null; }
        const data = await res.json().catch(() => null);
        return data == null ? null : { data };
    });
}

export function fetchEmbyStatusWithFallback(base, paths, options = {}) {
    return fetchEmbyFallback(base, paths, options, res => {
        if (!res) return null;
        res.body?.cancel().catch(() => {});
        return { status: res.status };
    });
}

export async function fetchItemCountsFromEmby(targetBase, token, customHeadersRaw, prefix, ua, opts = {}) {
    if (!targetBase || !token) return null;
    const qs = 'Recursive=true&api_key=' + encodeURIComponent(token);
    const r = await fetchEmbyJsonWithFallback(targetBase, ['/emby/Items/Counts?' + qs, '/Items/Counts?' + qs],
        { headers: buildEmbyReadHeaders(token, prefix, ua, customHeadersRaw), timeoutMs: 15000, fetchImpl: opts.fetchImpl });
    return !r ? null : r.unauthorized ? { unauthorized: true } : mapItemCounts(r.data);
}

export function latestLibraryScanEnd(tasks) {
    if (!Array.isArray(tasks)) return 0;
    let latest = 0;
    for (const task of tasks) {
        const key = String(task?.Key || '').toLowerCase();
        if (key !== 'refreshlibrary' && !key.includes('library')) continue;
        const end = task?.LastExecutionResult?.EndTimeUtc;
        if (end) latest = Math.max(latest, Math.floor(Date.parse(end) / 1000));
    }
    return latest;
}

export async function fetchLibraryScanLastEndFromEmby(targetBase, token, customHeadersRaw, prefix, ua, opts = {}) {
    if (!targetBase || !token) return 0;
    const qs = 'api_key=' + encodeURIComponent(token);
    const r = await fetchEmbyJsonWithFallback(targetBase, ['/emby/ScheduledTasks?' + qs, '/ScheduledTasks?' + qs],
        { headers: buildEmbyReadHeaders(token, prefix, ua, customHeadersRaw), timeoutMs: 5000, fetchImpl: opts.fetchImpl });
    return !r ? 0 : r.unauthorized ? -1 : latestLibraryScanEnd(r.data);
}

export async function authenticateByNameFromEmby(base, username, password, ua, prefix, opts = {}) {
    if (!base || !username || !ua) return null;
    const r = await fetchEmbyJsonWithFallback(base, ['/emby/Users/AuthenticateByName', '/Users/AuthenticateByName'],
        { method: 'POST', headers: buildEmbyLoginHeaders(prefix, ua), body: JSON.stringify({ Username: username, Pw: password || '' }), timeoutMs: 10000, fetchImpl: opts.fetchImpl });
    if (!r) return null;
    if (r.unauthorized) return { unauthorized: true };
    const token = r.data && (r.data.AccessToken || r.data.accessToken);
    return token ? { token } : null;
}

export async function probeEmbyNode(targetBase, customHeadersRaw, opts = {}) {
    const start = Date.now();
    const result = await fetchEmbyStatusWithFallback(targetBase, ['/emby/System/Info/Public', '/System/Info/Public', '/emby/Users/Public'], {
        timeoutMs: 8000, fetchImpl: opts.fetchImpl,
        headers: { 'User-Agent': EMBY_PROBE_UA, Accept: 'application/json,text/plain,*/*', 'X-Forward-Probe': '1', ...parseCustomHeadersForProbe(customHeadersRaw) },
    });
    const ms = Date.now() - start;
    if (!result) return { ok: false, ms, status: 0 };
    return { ok: (result.status >= 200 && result.status < 400) || result.status === 401 || result.status === 403, ms, status: result.status };
}

import { dbFirst } from '../db/helpers.js';
import { decryptSecret, encryptToken, decryptToken } from './tokens.js';
import { parseCustomHeaderEmbyToken } from './headers.js';
import { cacheEmbyAuthToken } from '../routing/route.js';
import { kvGet, EMBY_SHARED_USERNAME_KEY, EMBY_SHARED_PASSWORD_ENC_KEY } from '../db/kv.js';

export { DEFAULT_EMBY_UA } from './headers.js';

export async function getRecentUa(env, prefix) {
    try {
        const row = await dbFirst(env,
            `SELECT ua FROM visitor_logs WHERE prefix = ? AND ua IS NOT NULL AND ua != '' AND ua != 'Unknown' AND ua NOT LIKE 'Mozilla%' ORDER BY id DESC LIMIT 1`,
            prefix);
        return (row && String(row.ua || '').trim()) || null;
    } catch { return null; }
}

export async function getSharedCreds(env) {
    try {
        const username = String((await kvGet(env, EMBY_SHARED_USERNAME_KEY)) || '').trim();
        if (!username) return null;
        const passEnc = await kvGet(env, EMBY_SHARED_PASSWORD_ENC_KEY);
        return { username, password: (passEnc && await decryptSecret(env, passEnc)) || '' };
    } catch { return null; }
}

export async function resolveCreds(env, route) {
    const ru = route && String(route.emby_username || '').trim();
    if (ru) {
        const pw = route.emby_password_enc ? await decryptSecret(env, route.emby_password_enc) : '';
        return { username: ru, password: pw || '', source: 'route' };
    }
    const shared = await getSharedCreds(env);
    return shared ? { ...shared, source: 'shared' } : null;
}

export async function getEmbyToken(env, route, base, opts) {
    const manual = parseCustomHeaderEmbyToken(route.custom_headers);
    if (manual) return { token: manual, source: 'manual' };
    const ua = opts?.ua;
    if (!ua) return null;
    if (!opts?.forceLogin && route.emby_auth_cache) {
        const cached = await decryptToken(env, route.prefix, route.emby_auth_cache);
        if (cached) return { token: cached, source: 'cache' };
    }
    const creds = await resolveCreds(env, route);
    if (!creds?.username) return null;
    const auth = await authenticateByNameFromEmby(base, creds.username, creds.password, ua, route.prefix);
    if (!auth) return null;
    if (auth.unauthorized) return { unauthorized: true };
    try {
        const blob = await encryptToken(env, route.prefix, auth.token);
        await cacheEmbyAuthToken(env, route.prefix, blob, opts?.now || Math.floor(Date.now() / 1000));
        route.emby_auth_cache = blob;
    } catch {}
    return { token: auth.token, source: 'login' };
}
