// D1 access and shared fixed-window rate limiter + IP ban helper.
export function dbRun(env, sql, ...binds) { return env.DB.prepare(sql).bind(...binds).run(); }
export function dbAll(env, sql, ...binds) { return env.DB.prepare(sql).bind(...binds).all(); }
export function dbFirst(env, sql, ...binds) { return env.DB.prepare(sql).bind(...binds).first(); }
export function dbStmt(env, sql, ...binds) { return env.DB.prepare(sql).bind(...binds); }
export function dbBatch(env, stmts) { return env.DB.batch(stmts); }

export function resp429(retryAfterMs) {
    const secs = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return new Response('Too Many Requests', {
        status: 429,
        headers: { 'Retry-After': String(secs), 'Cache-Control': 'no-store' },
    });
}

export async function rateLimitFixedWindow(env, ip, now, { table, minuteLimit, hourlyLimit, banMs, reason }) {
    const ban = await dbFirst(env, `SELECT until FROM ip_bans WHERE ip = ?`, ip);
    if (ban && ban.until > now) return resp429(ban.until - now);

    const win = Math.floor(now / 60000);
    const row = await dbFirst(env,
        `INSERT INTO ${table} (ip, win, n) VALUES (?, ?, 1)
         ON CONFLICT(ip, win) DO UPDATE SET n = n + 1 RETURNING n`,
        ip, win);
    if (!row || row.n <= minuteLimit) return null;

    const agg = await dbFirst(env, `SELECT SUM(n) AS s FROM ${table} WHERE ip = ? AND win > ?`, ip, win - 60);
    if (agg && agg.s > hourlyLimit) {
        await dbRun(env, `INSERT OR REPLACE INTO ip_bans (ip, until, reason) VALUES (?, ?, ?)`, ip, now + banMs, reason);
        return resp429(banMs);
    }
    return resp429(60000);
}
