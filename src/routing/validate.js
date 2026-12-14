import { dbFirst, dbRun } from '../db/helpers.js';
import { kvGet, COUNTRY_ALLOWLIST_KEY, HOTLINK_ALLOW_HOSTS_KEY, MANUAL_REDIRECT_DOMAINS_KEY } from '../db/kv.js';

export { MANUAL_REDIRECT_DOMAINS_KEY };

export const RESERVED_ALIASES = new Set([
    'api', 'admin', '__client_rtt__', 'login', 'logout', 'assets', 'static', 'public',
    'health', 'healthz', 'ping', 'status', 'emby', 'web', 'stats',
    'favicon.ico', 'robots.txt', 'apple-touch-icon', 'sw.js', 'manifest.json', 'cdn-cgi',
]);
export const PREFIX_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function validateRoutePrefix(raw) {
    const prefix = String(raw || '').trim();
    if (!prefix) return '别名为空';
    if (!PREFIX_REGEX.test(prefix)) return '别名格式非法（仅允许字母/数字/_/-，且不超过 64 位，不能以特殊字符开头）';
    if (RESERVED_ALIASES.has(prefix.toLowerCase())) return `别名 "${prefix}" 为系统保留前缀`;
    return null;
}

export const DEFAULT_MANUAL_REDIRECT_DOMAINS = [
    'cn-beijing-data.aliyundrive.net', 'cn-shenzhen-data.aliyundrive.net',
    'alicdn-adrive-cn-data-yk.alicdn.com', '115.com', '115cdn.com', 'anxia.com',
    'pcs.drive.quark.cn', 'video-pcs.drive.quark.cn', 'mypikpak.com', 'mypikpak.net',
    'aliyuncs.com', 'myqcloud.com', 'myhuaweicloud.com', 'cos.ap-shanghai.myqcloud.com',
];

export const DEFAULT_OPTIMIZED_DOMAINS = [
    { domain: 'cf.090227.xyz', note: 'ZhiXuanWang 优选合集' },
    { domain: 'cf.zhetengsha.eu.org', note: '社区维护' },
    { domain: 'cdn.2020111.xyz', note: '2020111 推送' },
    { domain: 'xn--b6gac.eu.org', note: 'IPv6 友好' },
    { domain: 'cloudflare.182682.xyz', note: '182682 推送' },
    { domain: 'cf.877771.xyz', note: '877771 推送' },
    { domain: 'cf.0sm.com', note: '0sm 推送' },
    { domain: 'visa.com.sg', note: '亚太低延迟' },
    { domain: 'visa.com.hk', note: '香港' },
    { domain: 'time.is', note: '欧洲低延迟' },
    { domain: 'cf-ns.com', note: '通用' },
    { domain: 'icook.tw', note: '台湾' },
];

export const normalizeManualRedirectDomains = (domains) =>
    (Array.isArray(domains) ? domains : []).map(s => String(s || '').trim().toLowerCase()).filter(s => s && /^[a-z0-9.-]+$/.test(s));
export const parseManualRedirectDomains = (value) => normalizeManualRedirectDomains(String(value || '').split('\n'));
export const serializeManualRedirectDomains = (domains) => normalizeManualRedirectDomains(domains).join('\n');

export function hostMatchesAllowlist(host, set) {
    if (!host || !set || !set.size) return false;
    const h = host.toLowerCase();
    if (set.has(h)) return true;
    for (const d of set) if (h.endsWith('.' + d)) return true;
    return false;
}

export function createMemoryManualRedirectAllowlist(initialDomains = []) {
    let domains = normalizeManualRedirectDomains(initialDomains);
    return {
        readDomains: async () => [...domains],
        writeDomains: async next => (domains = normalizeManualRedirectDomains(next), [...domains]),
        readHosts: async () => new Set(domains),
    };
}

export async function readManualRedirectDomains(env) {
    const store = env?.MANUAL_REDIRECT_ALLOWLIST;
    if (store?.readDomains) return normalizeManualRedirectDomains(await store.readDomains());
    if (!env?.DB) return [];
    const row = await dbFirst(env, `SELECT v FROM kv_config WHERE k = '${MANUAL_REDIRECT_DOMAINS_KEY}'`);
    return parseManualRedirectDomains(row?.v || '');
}

export async function writeManualRedirectDomains(env, domains) {
    const cleaned = normalizeManualRedirectDomains(domains);
    if (env?.MANUAL_REDIRECT_ALLOWLIST?.writeDomains) await env.MANUAL_REDIRECT_ALLOWLIST.writeDomains(cleaned);
    if (env?.DB) {
        await dbRun(env, `INSERT OR REPLACE INTO kv_config (k, v, updated_at) VALUES ('${MANUAL_REDIRECT_DOMAINS_KEY}', ?, CURRENT_TIMESTAMP)`, serializeManualRedirectDomains(cleaned));
    }
    return cleaned;
}

export async function getManualRedirectHosts(env) {
    if (env?.MANUAL_REDIRECT_ALLOWLIST?.readHosts) return env.MANUAL_REDIRECT_ALLOWLIST.readHosts();
    return new Set(await readManualRedirectDomains(env));
}

export const loadCountryAllowlist = (env) => env.DB ? kvGet(env, COUNTRY_ALLOWLIST_KEY).catch(() => null) : Promise.resolve(null);
export const loadHotlinkHosts = (env) => env.DB ? kvGet(env, HOTLINK_ALLOW_HOSTS_KEY).catch(() => null) : Promise.resolve(null);
