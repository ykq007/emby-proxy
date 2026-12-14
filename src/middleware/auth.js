import { LOGIN_UI } from '../ui/login.js';
import { rateLimitFixedWindow } from '../db/helpers.js';

// Console cookie only belongs to the admin console and is never forwarded upstream.
const ADMIN_COOKIE = 'admin_token=';

export function readAdminToken(headers) {
    for (const part of (headers.get('Cookie') || '').split(';')) {
        const pair = part.trim();
        if (!pair.startsWith(ADMIN_COOKIE)) continue;
        try { return decodeURIComponent(pair.slice(ADMIN_COOKIE.length)); } catch { return null; }
    }
    return null;
}

export function removeAdminCookie(headers) {
    const cookies = headers.get('Cookie');
    if (!cookies?.includes(ADMIN_COOKIE)) return;
    const pairs = cookies.split(';').map(s => s.trim()).filter(Boolean);
    const keep = pairs.filter(pair => !pair.startsWith(ADMIN_COOKIE));
    if (keep.length === pairs.length) return;
    if (keep.length) headers.set('Cookie', keep.join('; '));
    else headers.delete('Cookie');
}

export async function requireAuth(request, env, url) {
    if (!env.ADMIN_TOKEN) return new Response('请在 Worker 变量中配置 ADMIN_TOKEN', { status: 500 });
    if (url.pathname !== '/' && !url.pathname.startsWith('/api/')) return null;

    if (readAdminToken(request.headers) !== env.ADMIN_TOKEN) {
        if (env.DB) {
            try {
                const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || 'unknown';
                const limited = await rateLimitFixedWindow(env, ip, Date.now(), {
                    table: 'auth_rl', minuteLimit: 12, hourlyLimit: 100, banMs: 3600000, reason: 'auth-bruteforce',
                });
                if (limited) return limited;
            } catch { /* fail-open on D1 rate-limit errors */ }
        }
        return url.pathname === '/'
            ? new Response(LOGIN_UI, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
            : new Response('Unauthorized', { status: 401 });
    }

    if (url.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
        const origin = request.headers.get('Origin');
        const site = request.headers.get('Sec-Fetch-Site');
        if ((origin !== null && origin !== url.origin) || (site && site !== 'same-origin' && site !== 'none')) {
            return new Response('Forbidden', { status: 403 });
        }
    }
    return null;
}
