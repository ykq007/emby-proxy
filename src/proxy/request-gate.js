import { loadCountryAllowlist, loadHotlinkHosts, hostMatchesAllowlist } from '../routing/validate.js';
import { rateLimitFixedWindow } from '../db/helpers.js';

export const requestCountry = (request) =>
    (request.cf?.country ?? request.headers.get('cf-ipcountry') ?? '').toUpperCase();

export function decideCountryGate(request, allowSet) {
    if (!allowSet) return null;
    const country = requestCountry(request);
    return !country || country === 'XX' || !allowSet.has(country)
        ? new Response('Forbidden: country not allowed', { status: 403 })
        : null;
}

export function decideHotlinkGate(request, hotlinkSet) {
    if (!hotlinkSet) return null;
    const ref = request.headers.get('referer') || request.headers.get('referrer') || '';
    if (!ref) return null;
    let refHost = '';
    try { refHost = new URL(ref).host.toLowerCase(); } catch {}
    const selfHost = new URL(request.url).host.toLowerCase();
    return refHost && refHost !== selfHost && !hostMatchesAllowlist(refHost, hotlinkSet)
        ? new Response('Forbidden: hotlink not allowed', { status: 403 })
        : null;
}

export async function applyRequestGate(request, env, config = null) {
    const countryBlocked = decideCountryGate(request, config ? config.countrySet : await loadCountryAllowlist(env));
    if (countryBlocked) return countryBlocked;
    return decideHotlinkGate(request, config ? config.hotlinkSet : await loadHotlinkHosts(env));
}

export async function guardPrefixScan(env, ip, now) {
    if (!env.DB || !ip || ip === 'Unknown') return null;
    try {
        return await rateLimitFixedWindow(env, ip, now, {
            table: 'scan_rl', minuteLimit: 30, hourlyLimit: 200, banMs: 3600000, reason: 'prefix-scan',
        });
    } catch { return null; }
}
