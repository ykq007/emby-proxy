import { dbAll, dbFirst } from '../db/helpers.js';
import { validateRoutePrefix } from '../routing/validate.js';
import { encryptSecret } from '../emby/tokens.js';
import { refreshBandwidth, formatBytes } from '../stats/traffic.js';
import { beijingDayStr } from '../util/clock.js';
import { PREV_ROW_SELECT, reorderRoutes, updateRouteColumns, importRoute, upsertRoute, deleteRoute } from '../routing/route.js';
import { forgetNode, renameNode } from '../viewers/store.js';
import { dropNodeSessions } from '../viewers/upstream.js';

export async function handleRoutes(request, env, ctx, url) {
    if (url.pathname === '/api/routes/reorder' && request.method === 'POST') {
        if (!env.DB) return Response.json({ success: false, error: '未绑定 DB' });
        try { await reorderRoutes(env, await request.json()); return Response.json({ success: true }); }
        catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (url.pathname === '/api/routes/monitor' && request.method === 'POST') {
        if (!env.DB) return Response.json({ success: false, error: '未绑定 DB' }, { status: 500 });
        try {
            const { prefix, enabled } = await request.json();
            if (!prefix) return Response.json({ success: false, error: '缺少 prefix' }, { status: 400 });
            await updateRouteColumns(env, prefix, { monitor_enabled: enabled ? 1 : 0 });
            return Response.json({ success: true });
        } catch (e) { return Response.json({ success: false, error: String(e?.message || e) }, { status: 500 }); }
    }

    if (url.pathname === '/api/routes/import' && request.method === 'POST') {
        if (!env.DB) return Response.json({ success: false, error: '未绑定 DB' });
        try {
            const routes = await request.json();
            const skipped = [];
            let imported = 0;
            for (const r of routes) {
                if (!r.prefix || !r.target) { skipped.push({ prefix: r.prefix || '(空)', reason: '缺少 prefix 或 target' }); continue; }
                const reason = validateRoutePrefix(r.prefix);
                if (reason) { skipped.push({ prefix: r.prefix, reason }); continue; }
                await importRoute(env, {
                    prefix: r.prefix, target: r.target, mode: r.mode || 'off', remark: r.remark || '',
                    group_name: r.group_name || '', last_play: r.last_play || '', icon: r.icon || '',
                    cache_img: r.cache_img || 'on', sort_order: r.sort_order || 0, custom_headers: r.custom_headers || '',
                    backend_url: r.backend_url || '', show_on_status: r.show_on_status ? 1 : 0, public_alias: r.public_alias || '',
                    media_counts_auto_auth: r.media_counts_auto_auth ? 1 : 0, keepalive_days: r.keepalive_days || 0,
                    keepalive_last_played_at: r.keepalive_last_played_at || 0, keepalive_last_reminded_at: r.keepalive_last_reminded_at || 0,
                });
                imported++;
            }
            return Response.json({ success: true, imported, skipped });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (!url.pathname.startsWith('/api/routes')) return null;
    if (!env.DB) return Response.json({ error: '由于未绑定 D1 数据库，反代功能不可用。' }, { status: 500 });

    if (request.method === 'GET') {
        const todayStr = beijingDayStr();
        const { results: routes } = await dbAll(env, `
            SELECT r.*, IFNULL(s.count, 0) as todayReqs,
                   (SELECT SUM(count) FROM request_stats WHERE prefix = r.prefix) as totalReqs
              FROM routes r LEFT JOIN request_stats s ON r.prefix = s.prefix AND s.date = ?
             ORDER BY r.sort_order ASC, r.prefix ASC`, todayStr);

        if (env.CF_API_TOKEN && env.CF_ZONE_ID && routes?.length) {
            let bwRows = await dbAll(env, `SELECT prefix, bytes FROM route_bandwidth_today WHERE day = ?`, todayStr);
            if (!bwRows.results?.length) {
                try { await refreshBandwidth(env); bwRows = await dbAll(env, `SELECT prefix, bytes FROM route_bandwidth_today WHERE day = ?`, todayStr); } catch {}
            }
            const bwMap = new Map((bwRows.results || []).map(b => [b.prefix, b.bytes]));
            for (const r of routes) r.todayBandwidth = formatBytes(bwMap.get(r.prefix) || 0);
        }
        for (const r of (routes || [])) {
            r.has_emby_password = r.emby_password_enc ? 1 : 0;
            delete r.emby_password_enc;
        }
        return Response.json(routes || []);
    }

    if (request.method === 'POST') {
        const data = await request.json();
        const invalidReason = validateRoutePrefix(data.prefix);
        if (invalidReason) return Response.json({ success: false, error: `路由别名 "${data.prefix}" 不可用：${invalidReason}` }, { status: 400 });

        const lookupPrefix = (data.oldPrefix && data.oldPrefix !== data.prefix) ? data.oldPrefix : data.prefix;
        const old = await dbFirst(env, `SELECT ${PREV_ROW_SELECT} FROM routes WHERE prefix = ?`, lookupPrefix);
        if (data.oldPrefix && data.oldPrefix !== data.prefix) {
            await deleteRoute(env, data.oldPrefix);
            await renameNode(env, data.oldPrefix, data.prefix);
        }

        const embyUsername = data.emby_username === undefined ? (old?.emby_username || '') : String(data.emby_username || '').trim();
        let embyPasswordEnc = old?.emby_password_enc || '';
        if (!embyUsername) embyPasswordEnc = '';
        else if (typeof data.emby_password === 'string' && data.emby_password.length > 0) embyPasswordEnc = await encryptSecret(env, data.emby_password);

        const credsChanged = embyUsername !== (old?.emby_username || '') || embyPasswordEnc !== (old?.emby_password_enc || '');
        const pickBool = (val, def) => val === undefined ? def : (val ? 1 : 0);

        await upsertRoute(env, {
            prefix: data.prefix, target: data.target, mode: data.mode || 'off', remark: data.remark || '',
            group_name: (data.group_name || '').trim(), icon: data.icon || '', cache_img: data.cache_img || 'on',
            sort_order: old?.sort_order ?? 0, custom_headers: data.custom_headers || '', backend_url: data.backend_url || '',
            show_on_status: pickBool(data.show_on_status, old?.show_on_status | 0),
            public_alias: data.public_alias === undefined ? (old?.public_alias || '') : String(data.public_alias || '').trim(),
            media_counts_auto_auth: pickBool(data.media_counts_auto_auth, old?.media_counts_auto_auth | 0),
            monitor_enabled: pickBool(data.monitor_enabled, old ? (old.monitor_enabled == null ? 1 : old.monitor_enabled | 0) : 0),
            last_play: old?.last_play || '',
            emby_auth_cache: credsChanged ? '' : (old?.emby_auth_cache || ''),
            emby_auth_seen_at: credsChanged ? 0 : (old?.emby_auth_seen_at | 0),
            emby_auth_used_at: old?.emby_auth_used_at | 0,
            keepalive_days: Math.min(365, Math.max(0, parseInt(data.keepalive_days, 10) || 0)),
            keepalive_last_played_at: old?.keepalive_last_played_at | 0,
            keepalive_last_reminded_at: old?.keepalive_last_reminded_at | 0,
            emby_username: embyUsername, emby_password_enc: embyPasswordEnc,
            max_concurrent: old?.max_concurrent | 0, viewers_enabled: old?.viewers_enabled | 0,
        });
        if (credsChanged) await dropNodeSessions(env, data.prefix);
        return Response.json({ success: true });
    }

    if (request.method === 'DELETE') {
        const prefix = url.searchParams.get('prefix');
        await deleteRoute(env, prefix);
        await forgetNode(env, prefix);
        return Response.json({ success: true });
    }
    return new Response('Method not allowed', { status: 405 });
}
