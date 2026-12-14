import { ensureSchema } from '../db/schema.js';
import { dbAll, dbFirst, dbRun, dbStmt, dbBatch } from '../db/helpers.js';
import { maybeRefreshOptimizedDomains } from '../optimized/vps789.js';

export async function handleOptimizedDomains(request, env, ctx, url) {
    if (!url.pathname.startsWith('/api/optimized-domains')) return null;
    if (!env.DB) return Response.json({ success: false, error: '未绑定 D1 数据库' });
    await ensureSchema(env);
    const p = url.pathname, m = request.method;

    if (p === '/api/optimized-domains' && m === 'GET') {
        try { await maybeRefreshOptimizedDomains(env, ctx); } catch {}
        const [{ results }, { results: colos }] = await Promise.all([
            dbAll(env, `SELECT id, domain, note, builtin, enabled, last_ms FROM optimized_domains ORDER BY builtin DESC, id ASC`),
            dbAll(env, `SELECT colo, COUNT(*) AS n FROM visitor_logs WHERE colo != '' AND timestamp > datetime('now', '-1 day') GROUP BY colo ORDER BY n DESC`),
        ]);
        return Response.json({ success: true, items: results || [], colos: colos || [] });
    }
    if (p === '/api/optimized-domains' && m === 'POST') {
        try {
            const { domain, note } = await request.json();
            const d = String(domain || '').trim().toLowerCase();
            if (!d || !/^[a-z0-9.-]+$/.test(d)) return Response.json({ success: false, error: '域名格式非法' }, { status: 400 });
            await dbRun(env, `INSERT OR IGNORE INTO optimized_domains (domain, note, builtin, enabled) VALUES (?, ?, 0, 1)`, d, String(note || ''));
            return Response.json({ success: true });
        } catch (e) { return Response.json({ success: false, error: e.message }, { status: 400 }); }
    }
    if (p === '/api/optimized-domains/speedtest' && m === 'POST') {
        let items;
        try { ({ items } = await request.json()); } catch { items = null; }
        if (!Array.isArray(items)) return Response.json({ success: false, error: 'items 必须是数组' }, { status: 400 });
        const stmts = items.filter(x => Number.isInteger(x?.id) && Number.isInteger(x?.ms))
            .map(x => dbStmt(env, `UPDATE optimized_domains SET last_ms = ? WHERE id = ?`, x.ms < 0 ? -1 : x.ms, x.id));
        if (stmts.length) await dbBatch(env, stmts);
        return Response.json({ success: true, saved: stmts.length });
    }
    if (p.startsWith('/api/optimized-domains/')) {
        const id = parseInt(p.split('/').pop(), 10);
        if (!id) return Response.json({ success: false, error: 'invalid id' }, { status: 400 });
        const row = await dbFirst(env, `SELECT * FROM optimized_domains WHERE id = ?`, id);
        if (!row) return Response.json({ success: false, error: '记录不存在' }, { status: 404 });
        if (m === 'PATCH') {
            try {
                const body = await request.json();
                await dbRun(env, `UPDATE optimized_domains SET enabled = ?, note = ? WHERE id = ?`,
                    body.enabled === undefined ? row.enabled : (body.enabled ? 1 : 0),
                    body.note === undefined ? row.note : String(body.note || ''), id);
                return Response.json({ success: true });
            } catch (e) { return Response.json({ success: false, error: e.message }, { status: 400 }); }
        }
        if (m === 'DELETE') {
            if (row.builtin) return Response.json({ success: false, error: '内置域名不可删除（可禁用）' }, { status: 400 });
            await dbRun(env, `DELETE FROM optimized_domains WHERE id = ?`, id);
            return Response.json({ success: true });
        }
        return new Response('Method not allowed', { status: 405 });
    }
    return null;
}
