// UTC+8 (Beijing) time helpers and shared JSON response helper.
export const BEIJING_OFFSET_MS = 8 * 3600000;

export function nowBeijing(nowMs = Date.now()) {
    return new Date(nowMs + BEIJING_OFFSET_MS);
}

export function beijingDayStr(nowMs = Date.now()) {
    return nowBeijing(nowMs).toISOString().split('T')[0];
}

export function beijingDayWindow(nowMs = Date.now()) {
    const end = new Date(nowMs);
    const midnight = nowBeijing(nowMs);
    midnight.setUTCHours(0, 0, 0, 0);
    const start = new Date(midnight.getTime() - BEIJING_OFFSET_MS);
    return { start, end, startIso: start.toISOString(), endIso: end.toISOString(), day: beijingDayStr(nowMs) };
}

export function formatBeijingTimestamp(nowMs = Date.now()) {
    return nowBeijing(nowMs).toISOString().replace('T', ' ').slice(0, 19);
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
    return Response.json(body, {
        status,
        headers: { 'Access-Control-Allow-Origin': '*', ...extraHeaders },
    });
}
