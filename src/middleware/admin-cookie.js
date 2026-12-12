// 管理 Cookie 只属于控制台。节点的其他 Cookie 不解码、不改值。
const ADMIN_COOKIE = 'admin_token=';

export function readAdminToken(headers) {
    const cookies = headers.get('Cookie') || '';
    for (const part of cookies.split(';')) {
        const pair = part.trim();
        if (!pair.startsWith(ADMIN_COOKIE)) continue;
        try { return decodeURIComponent(pair.slice(ADMIN_COOKIE.length)); }
        catch { return null; }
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
