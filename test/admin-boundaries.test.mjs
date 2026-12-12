import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { requireAuth } from '../src/middleware/auth.js';
import { buildUpstreamHeaders } from '../src/emby/headers.js';
import { decideCountryGate } from '../src/proxy/request-gate.js';

const api = new URL('https://console.example.test/api/status/global-flags');
const env = { ADMIN_TOKEN: randomUUID() + '+/=' };
const consoleCookie = 'admin_token=' + encodeURIComponent(env.ADMIN_TOKEN);

function checkAdmin(method, headers) {
    return requireAuth(new Request(api, { method, headers: { Cookie: consoleCookie, ...headers } }), env, api);
}

test('console and direct admin requests keep the existing cookie contract', async () => {
    const same = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin' };
    assert.equal(await checkAdmin('POST', same), null);
    assert.equal(await checkAdmin('PUT', { ...same, Cookie: 'theme=light;' + consoleCookie }), null);
    assert.equal(await checkAdmin('DELETE', {}), null);
    assert.equal(await checkAdmin('GET', { Cookie: 'theme=dark; ' + consoleCookie }), null);
});

test('browser admin writes are limited to the console origin', async () => {
    const sibling = { Origin: 'https://reports.example.test' };
    assert.equal((await checkAdmin('POST', sibling))?.status, 403);
    assert.equal((await checkAdmin('PUT', { 'Sec-Fetch-Site': 'same-site' }))?.status, 403);
});

test('native playback requests do not require a console session', async () => {
    const request = new Request('https://console.example.test/library/emby/Sessions/Playing', { method: 'POST' });
    assert.equal(await requireAuth(request, env, new URL(request.url)), null);
});

test('the console cookie stays local without changing node cookies or request headers', () => {
    const url = new URL('https://node.example.test');
    const req = new Request('https://console.example.test/library/', {
        headers: { Cookie: 'theme=light; ' + consoleCookie + '; locale=zh', Accept: 'application/json' },
    });
    const headers = buildUpstreamHeaders(req, url, 'off');
    assert.ok(headers.get('Cookie') === 'theme=light; locale=zh');
    assert.equal(headers.get('Accept'), 'application/json');
    assert.ok(req.headers.get('Cookie').includes(consoleCookie));
    const onlyConsole = new Request(req, { headers: { Cookie: consoleCookie } });
    assert.equal(buildUpstreamHeaders(onlyConsole, url, 'off').has('Cookie'), false);
});

test('Request gate uses the Worker country and retains the header fallback', () => {
    const req = new Request('https://console.example.test/library/', { headers: { 'CF-IPCountry': 'SG' } });
    const allowed = new Set(['MY']);
    assert.equal(decideCountryGate(req, allowed)?.status, 403);
    req.cf = { country: 'MY' };
    assert.equal(decideCountryGate(req, allowed), null);
    assert.equal(decideCountryGate(req, new Set(['SG']))?.status, 403);
});
