import { removeAdminCookie } from '../middleware/auth.js';

export const DEFAULT_EMBY_UA = 'Emby/4.8 (Forward)';
export const isBrowserUa = (ua) => /^\s*Mozilla\//i.test(String(ua || ''));
export const BROWSER_BLOCKED_MESSAGE = 'Browsers are not allowed for viewer accounts. Please use an Emby app.';

function parseHeaderLines(raw) {
    if (!raw) return [];
    const s = String(raw);
    try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object') return Object.entries(parsed).map(([k, v]) => [k, String(v)]);
    } catch {}
    return s.split(/\r?\n/).flatMap(line => {
        const idx = line.indexOf(':');
        if (idx <= 0) return [];
        const k = line.slice(0, idx).trim();
        return k ? [[k, line.slice(idx + 1).trim()]] : [];
    });
}

export function parseCustomHeadersForProbe(customHeadersRaw) {
    const out = {};
    for (const [k, v] of parseHeaderLines(customHeadersRaw)) {
        if (/^[A-Za-z0-9-]+$/.test(k) && v) out[k] = v;
    }
    return out;
}

export function parseCustomHeaderEmbyToken(customHeadersRaw) {
    for (const [k, v] of parseHeaderLines(customHeadersRaw)) {
        if (/^(X-Emby-Token|X-MediaBrowser-Token)$/i.test(k) && v) return v;
    }
    return null;
}

function buildForwardIdentity(prefix, ua, token) {
    const deviceId = String(prefix || 'forward');
    const authParts = [
        'MediaBrowser Client="Forward"',
        'Device="Forward"',
        `DeviceId="${deviceId.replace(/"/g, '')}"`,
        'Version="1.0.0"',
    ];
    if (token !== undefined) authParts.push(`Token="${String(token || '').replace(/"/g, '')}"`);
    const authHeader = authParts.join(', ');
    const h = {
        Accept: 'application/json',
        Authorization: authHeader,
        'X-Emby-Authorization': authHeader,
        'X-Emby-Client': 'Forward',
        'X-Emby-Device-Name': 'Forward',
        'X-Emby-Device-Id': deviceId,
        'X-Emby-Client-Version': '1.0.0',
    };
    if (token !== undefined) h['X-Emby-Token'] = token;
    else h['Content-Type'] = 'application/json';
    if (ua) h['User-Agent'] = ua;
    return h;
}

export const buildEmbyClientHeaders = (token, prefix, ua) => buildForwardIdentity(prefix, ua, token);
export const buildEmbyLoginHeaders = (prefix, ua) => buildForwardIdentity(prefix, ua, undefined);

export function buildUpstreamHeaders(request, targetUrl, currentMode, customHeadersRaw) {
    const h = new Headers(request.headers);
    removeAdminCookie(h);
    h.set('Host', targetUrl.host);
    h.delete('Accept-Encoding');

    const realIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
    for (const k of ['cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-real-ip']) h.delete(k);

    if (currentMode === 'strict') {
        h.delete('X-Forwarded-Proto'); h.delete('X-Forwarded-Host');
        h.set('Origin', targetUrl.origin); h.set('Referer', targetUrl.origin + '/');
    }
    if (realIp && currentMode !== 'off') {
        if (currentMode === 'realip_only' || currentMode === 'dual' || currentMode === 'strict') h.set('X-Real-IP', realIp);
        if (currentMode === 'dual' || currentMode === 'strict') h.set('X-Forwarded-For', realIp);
    }
    if (customHeadersRaw) {
        String(customHeadersRaw).split('\n').forEach(line => {
            const idx = line.indexOf(':');
            if (idx > 0) {
                const key = line.slice(0, idx).trim();
                if (key) h.set(key, line.slice(idx + 1).trim());
            }
        });
    }
    return h;
}
