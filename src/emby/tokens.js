import { cacheEmbyAuthToken } from '../routing/route.js';

export const HARVEST_MEM = new Map();

export function b64encode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
}
export function b64decode(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function deriveAesKey(env, salt, info) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(env.ADMIN_TOKEN || '')), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(salt), info: enc.encode(info) },
        baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
}

export const tokenKey = (env, prefix) => deriveAesKey(env, String(prefix || ''), 'emby-proxy:harvested-token');
const credKey = (env) => deriveAesKey(env, 'emby-proxy:credential', 'emby-proxy:credential-v1');

async function aesEncrypt(key, plaintext) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
    return b64encode(iv) + '.' + b64encode(new Uint8Array(ct));
}

async function aesDecrypt(key, blob) {
    if (!blob || typeof blob !== 'string') return null;
    const parts = blob.split('.');
    if (parts.length !== 2) return null;
    try {
        const iv = b64decode(parts[0]);
        if (iv.length !== 12) return null;
        return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, b64decode(parts[1])));
    } catch { return null; }
}

export async function encryptSecret(env, plaintext) { return plaintext ? aesEncrypt(await credKey(env), plaintext) : ''; }
export async function decryptSecret(env, blob) { return aesDecrypt(await credKey(env), blob); }
export async function encryptToken(env, prefix, token) { return aesEncrypt(await tokenKey(env, prefix), token); }
export async function decryptToken(env, prefix, blob) { return aesDecrypt(await tokenKey(env, prefix), blob); }

export function extractEmbyToken(request) {
    const h = request.headers;
    const direct = h.get('X-Emby-Token') || h.get('X-MediaBrowser-Token');
    if (direct) return direct.trim();
    const ea = h.get('X-Emby-Authorization');
    const eaMatch = ea && /Token="?([^",\s]+)"?/i.exec(ea);
    if (eaMatch) return eaMatch[1].trim();
    const auth = h.get('Authorization');
    const authMatch = auth && /MediaBrowser[^,]*Token="?([^",\s]+)"?/i.exec(auth);
    if (authMatch) return authMatch[1].trim();
    try { return new URL(request.url).searchParams.get('api_key')?.trim() || null; } catch { return null; }
}

export async function persistHarvestedToken(env, prefix, token, now) {
    try { await cacheEmbyAuthToken(env, prefix, await encryptToken(env, prefix, token), now); }
    catch (e) { console.log('persistHarvestedToken error:', e.message); }
}
