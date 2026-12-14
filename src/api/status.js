import { ensureSchema } from '../db/schema.js';
import { dbAll, dbFirst } from '../db/helpers.js';
import { loadStatusData } from '../status/page.js';
import { encryptSecret } from '../emby/tokens.js';
import { invalidateConfigCache } from '../proxy/config-cache.js';
import { PREFIX_SELECT, ROUTE_CREDS_SELECT, updateRouteColumns, clearEmbyAuthCache } from '../routing/route.js';
import { kvGet, kvSet, COUNTRY_ALLOWLIST_KEY, HOTLINK_ALLOW_HOSTS_KEY, EMBY_SHARED_USERNAME_KEY, EMBY_SHARED_PASSWORD_ENC_KEY } from '../db/kv.js';

const fail = (error, status = 400) => Response.json({ success: false, error }, { status });

export async function handleStatusApi(request, env, ctx, url) {
    const p = url.pathname, m = request.method;
    if (!p.startsWith('/api/status/')) return null;
    if (!env.DB) return fail('未绑定 D1 数据库', 500);

    if (p === '/api/status/probes' && m === 'GET') {
        try {
            const data = await loadStatusData(env, { liveRefresh: true, ctx });
            return Response.json({ success: true, cards: data.cards }, { headers: { 'Cache-Control': 'no-store' } });
        } catch { return fail('读取探测记录失败', 500); }
    }

    await ensureSchema(env);
    if (p === '/api/status/auth-state' && m === 'GET') {
        const { results } = await dbAll(env, `
            SELECT prefix, show_on_status, public_alias, media_counts_auto_auth,
                   CASE WHEN emby_auth_cache = '' THEN 0 ELSE 1 END AS has_token,
                   emby_username,
                   CASE WHEN emby_password_enc = '' THEN 0 ELSE 1 END AS has_password,
                   emby_auth_seen_at, emby_auth_used_at FROM routes`);
        return Response.json({ success: true, items: results || [] });
    }
    if (p === '/api/status/global-flags' && m === 'GET') {
        const [countrySet, hotlinkSet] = await Promise.all([kvGet(env, COUNTRY_ALLOWLIST_KEY), kvGet(env, HOTLINK_ALLOW_HOSTS_KEY)]);
        return Response.json({
            success: true,
            country_allowlist: countrySet ? [...countrySet].join(',') : '',
            hotlink_allow_hosts: hotlinkSet ? [...hotlinkSet].join(',') : '',
        });
    }
    if (p === '/api/status/emby-creds' && m === 'GET') {
        const [username, passEnc] = await Promise.all([kvGet(env, EMBY_SHARED_USERNAME_KEY), kvGet(env, EMBY_SHARED_PASSWORD_ENC_KEY)]);
        return Response.json({ success: true, username: username || '', has_password: passEnc ? 1 : 0 });
    }

    if (m !== 'POST') return null;
    try {
        const body = await request.json();
        if (p === '/api/status/global-flags') {
            if (body.country_allowlist !== undefined) await kvSet(env, COUNTRY_ALLOWLIST_KEY, body.country_allowlist);
            if (body.hotlink_allow_hosts !== undefined) await kvSet(env, HOTLINK_ALLOW_HOSTS_KEY, body.hotlink_allow_hosts);
            invalidateConfigCache();
            return Response.json({ success: true });
        }
        if (p === '/api/status/emby-creds') {
            const username = String(body.username || '').trim();
            await kvSet(env, EMBY_SHARED_USERNAME_KEY, username);
            if (!username) await kvSet(env, EMBY_SHARED_PASSWORD_ENC_KEY, '');
            else if (typeof body.password === 'string' && body.password.length > 0) await kvSet(env, EMBY_SHARED_PASSWORD_ENC_KEY, await encryptSecret(env, body.password));
            return Response.json({ success: true });
        }

        const prefix = String(body.prefix || '').trim();
        if (!prefix) return fail('缺少 prefix');
        if (p === '/api/status/revoke-auth') {
            await clearEmbyAuthCache(env, prefix, { clearUsedAt: true });
            return Response.json({ success: true });
        }
        if (p === '/api/status/route-flags') {
            if (!await dbFirst(env, `SELECT ${PREFIX_SELECT} FROM routes WHERE prefix = ?`, prefix)) return fail('节点不存在', 404);
            const fields = {};
            if (body.show_on_status !== undefined) fields.show_on_status = body.show_on_status ? 1 : 0;
            if (body.public_alias !== undefined) fields.public_alias = String(body.public_alias || '').trim();
            if (body.media_counts_auto_auth !== undefined) fields.media_counts_auto_auth = body.media_counts_auto_auth ? 1 : 0;
            if (!Object.keys(fields).length) return fail('无字段需要更新');
            await updateRouteColumns(env, prefix, fields);
            return Response.json({ success: true });
        }
        if (p === '/api/status/route-creds') {
            const prev = await dbFirst(env, `SELECT ${ROUTE_CREDS_SELECT} FROM routes WHERE prefix = ?`, prefix);
            if (!prev) return fail('节点不存在', 404);
            const username = String(body.emby_username || '').trim();
            let passEnc = prev.emby_password_enc || '';
            if (!username) passEnc = '';
            else if (typeof body.emby_password === 'string' && body.emby_password.length > 0) passEnc = await encryptSecret(env, body.emby_password);
            const changed = username !== (prev.emby_username || '') || passEnc !== (prev.emby_password_enc || '');
            await updateRouteColumns(env, prefix, {
                emby_username: username, emby_password_enc: passEnc,
                emby_auth_cache: changed ? '' : (prev.emby_auth_cache || ''),
                ...(changed ? { emby_auth_seen_at: 0 } : {}),
            });
            return Response.json({ success: true });
        }
    } catch (e) { return fail(e.message); }
    return null;
}
