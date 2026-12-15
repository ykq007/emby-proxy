import { dbFirst, dbRun, dbStmt } from './helpers.js';

export const SCHEMA_VERSION_KEY = 'schema_version';
export const MANUAL_REDIRECT_DOMAINS_KEY = 'manual_redirect_domains';
export const COUNTRY_ALLOWLIST_KEY = 'proxy_country_allowlist';
export const HOTLINK_ALLOW_HOSTS_KEY = 'hotlink_allow_hosts';
export const EMBY_LAST_ROLLUP_TS_KEY = 'emby_last_rollup_ts';
export const EMBY_SHARED_USERNAME_KEY = 'emby_shared_username';
export const EMBY_SHARED_PASSWORD_ENC_KEY = 'emby_shared_password_enc';
export const OPTIMIZED_VPS789_FETCHED_AT_KEY = 'optimized_vps789_fetched_at';

function tokenListCodec(splitRe, norm) {
    return {
        parse(raw) {
            if (!raw) return null;
            const set = new Set(String(raw).split(splitRe).map(s => norm(s.trim())).filter(Boolean));
            return set.size ? set : null;
        },
        serialize(val) {
            const arr = val instanceof Set ? [...val] : Array.isArray(val) ? val : String(val || '').split(splitRe);
            return [...new Set(arr.map(s => norm(String(s || '').trim())).filter(Boolean))].join(',');
        },
    };
}

export const countryAllowlistCodec = tokenListCodec(',', s => s.toUpperCase());
export const hotlinkHostsCodec = tokenListCodec(/[,\n]/, s => s.toLowerCase());

const CODECS = {
    [COUNTRY_ALLOWLIST_KEY]: countryAllowlistCodec,
    [HOTLINK_ALLOW_HOSTS_KEY]: hotlinkHostsCodec,
};
const RAW_CODEC = {
    parse: v => (v === undefined || v === null ? null : String(v)),
    serialize: v => (v === undefined || v === null ? '' : String(v)),
};
const codecFor = key => CODECS[key] || RAW_CODEC;

export async function kvGet(env, key) {
    if (!env?.DB) return codecFor(key).parse(null);
    const row = await dbFirst(env, `SELECT v FROM kv_config WHERE k = ?`, key);
    return codecFor(key).parse(row ? row.v : null);
}

export function kvSetStmt(env, key, value) {
    return dbStmt(env, `INSERT OR REPLACE INTO kv_config (k, v, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`, key, codecFor(key).serialize(value));
}

export function kvSet(env, key, value) { return kvSetStmt(env, key, value).run(); }
export function kvDelete(env, key) { return dbRun(env, `DELETE FROM kv_config WHERE k = ?`, key); }
