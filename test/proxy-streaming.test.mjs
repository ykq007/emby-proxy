// Exercise the real Worker → route → forward path; no network, accounts or remote stores.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { UPSTREAM_CB } from '../src/proxy/circuit-breaker.js';
import { __resetConfigCache, __setConfigForTest } from '../src/proxy/config-cache.js';
import { createD1Fake } from './helpers/d1-fake.mjs';

beforeEach(() => {
    UPSTREAM_CB.clear();
    __resetConfigCache();
    const target = 'https://one.test/media,https://two.test/media';
    __setConfigForTest({ routesMap: new Map([['node', { target, cache_img: 'on' }]]) });
});

async function visit(path, init = {}, bucket) {
    const request = new Request('https://proxy.test/node' + path, init);
    const pending = [];
    const env = { ADMIN_TOKEN: 'fixture', DB: createD1Fake(), POSTER_CACHE: bucket };
    const response = await worker.fetch(request, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
    return response;
}

test('streamed upload begins before EOF and forwards every byte exactly once', async t => {
    let sent = 0, initial, received;
    const body = new ReadableStream({
        pull(controller) {
            if (sent === 10) return controller.close();
            controller.enqueue(new Uint8Array(1024 * 1024).fill(++sent));
        },
    }, { highWaterMark: 0 });
    const upstream = t.mock.method(globalThis, 'fetch', async request => {
        initial = sent;
        received = [];
        for await (const chunk of request.body) received.push([chunk.length, chunk[0]]);
        return new Response(null, { status: 204 });
    });
    const r = await visit('/Items/42/Images/Primary', { method: 'POST', body, duplex: 'half' });
    assert.equal(r.status, 204);
    assert.ok(initial < 10, 'transport did not wait for the full upload');
    assert.deepEqual(received, Array.from({ length: 10 }, (_, i) => [1024 * 1024, i + 1]));
    assert.equal(upstream.mock.callCount(), 1);
    assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('ambiguous watch writes do not replay on another scheme or address', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async req => {
        await req.text();
        if (req.method === 'DELETE') throw new Error('lost response');
        return new Response(null, { status: 503, headers: { 'Retry-After': '10' } });
    });
    const failed = await visit('/Sessions/Playing/Progress', { method: 'POST', body: '{}' });
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('retry-after'), '10');
    assert.equal(upstream.mock.callCount(), 1);
    const ambiguous = await visit('/Users/u/PlayedItems/42', { method: 'DELETE' });
    assert.equal(ambiguous.status, 502);
    assert.equal(upstream.mock.callCount(), 2);
    assert.doesNotMatch(await ambiguous.text(), /lost response/);
});

test('legitimate relative redirect uses the winning address, disposing the failed stream', async t => {
    let cancelled = false;
    const upstream = t.mock.method(globalThis, 'fetch', async req => {
        if (new URL(req.url).host === 'one.test') {
            const body = new ReadableStream({ cancel() { cancelled = true; } });
            return new Response(body, { status: 502 });
        }
        return new Response(null, { status: 307, headers: { Location: '../next/part.ts?v=2' } });
    });
    const r = await visit('/season/one/index.m3u8');
    assert.equal(upstream.mock.callCount(), 2);
    assert.equal(r.status, 307);
    assert.equal(r.headers.get('location'), '/node/' + encodeURIComponent('https://two.test/media/season/next/part.ts?v=2'));
    assert.equal(cancelled, true);
});

test('Range and If-Range reach the healthy media address and stream partial bytes unchanged', async t => {
    let finish;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(Uint8Array.of(1, 2));
            finish = () => { controller.enqueue(Uint8Array.of(3, 4)); controller.close(); };
        },
    });
    const upstream = t.mock.method(globalThis, 'fetch', async req => {
        if (new URL(req.url).host === 'one.test') return new Response(null, { status: 503 });
        return new Response(body, { status: 206, headers: {
            'Content-Type': 'video/mp4', 'Content-Length': '4', 'Content-Range': 'bytes 2-5/12',
        } });
    });
    const r = await visit('/Videos/42/stream.mp4', { headers: { Range: 'bytes=2-5', 'If-Range': '"v1"' } });
    assert.equal(upstream.mock.callCount(), 2);
    for (const { arguments: [request] } of upstream.mock.calls) {
        assert.equal(request.headers.get('range'), 'bytes=2-5');
        assert.equal(request.headers.get('if-range'), '"v1"');
    }
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '4');
    assert.equal(r.headers.get('content-range'), 'bytes 2-5/12');
    const reader = r.body.getReader();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(1, 2));
    finish();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(3, 4));
    assert.equal((await reader.read()).done, true);
});

test('HEAD for a manifest preserves origin length and has no body', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': '256' },
    }));
    const r = await visit('/library/main.m3u8', { method: 'HEAD' });
    assert.equal(r.headers.get('content-length'), '256');
    assert.equal(r.body, null);
});

test('a denial cannot turn into a retry that drops the Range or a validator', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
    for (const headers of [{ Range: 'bytes=0-' }, { 'If-None-Match': '"v2"' }]) {
        const r = await visit('/library/part.ts', { headers });
        assert.equal(r.status, 403);
    }
    assert.equal(upstream.mock.callCount(), 2);
});

test('poster ranges, validators, revalidation and personal requests bypass shared full-body caches', async t => {
    const get = t.mock.fn(async () => ({ body: Uint8Array.of(9) }));
    const put = t.mock.fn();
    const upstream = t.mock.method(globalThis, 'fetch', async req => {
        const status = req.headers.has('Range') ? 206 : req.headers.has('If-None-Match') ? 304 : 200;
        return new Response(null, { status, headers: { 'Content-Type': 'image/png' } });
    });
    for (const [headers, expected] of [
        [{ Range: 'bytes=1-3' }, 206], [{ 'If-None-Match': '"v2"' }, 304],
        [{ 'Cache-Control': 'no-cache' }, 200], [{ Pragma: 'no-cache' }, 200],
        [{ Authorization: 'fixture' }, 200], [{ Cookie: 'locale=en' }, 200],
    ]) {
        const r = await visit('/Images/poster.png', { headers }, { get, put });
        assert.equal(r.status, expected);
        assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    const personal = await visit('/Images/poster.png?api_key=fixture', {}, { get, put });
    assert.equal(personal.headers.get('cache-control'), 'no-store');
    assert.equal(get.mock.callCount(), 0);
    assert.equal(put.mock.callCount(), 0);
    assert.equal(upstream.mock.callCount(), 7);
});

test('failed, private, session-setting and variant images never receive a public day-long TTL', async t => {
    const put = t.mock.fn();
    let origin;
    t.mock.method(globalThis, 'fetch', async () => origin);
    for (const [status, headers] of [
        [404, {}], [200, { 'Cache-Control': 'private, no-store' }],
        [200, { 'Set-Cookie': 'locale=en' }], [200, { Vary: 'Accept' }],
    ]) {
        origin = new Response(Uint8Array.of(7), { status, headers: { 'Content-Type': 'image/png', ...headers } });
        const r = await visit('/Images/cover.png', {}, { get: async () => null, put });
        assert.equal(r.status, status);
        assert.doesNotMatch(r.headers.get('cache-control') ?? '', /public|max-age=86400/);
        assert.deepEqual(new Uint8Array(await r.arrayBuffer()), Uint8Array.of(7));
    }
    assert.equal(put.mock.callCount(), 0);
});

test('unknown-length large poster stops the cache branch early and preserves the client stream', async t => {
    let chunks = 0;
    const put = t.mock.fn();
    const body = new ReadableStream({
        pull(controller) {
            if (chunks === 16) return controller.close();
            controller.enqueue(new Uint8Array(1024 * 1024).fill(++chunks));
        },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'Content-Type': 'image/png' } }));
    const r = await visit('/Images/large.png', {}, { get: async () => null, put });
    assert.ok(chunks < 16, 'cache branch stopped without reading the entire poster');
    assert.equal(put.mock.callCount(), 0);
    let index = 0;
    for await (const chunk of r.body) assert.equal(chunk[0], ++index);
    assert.equal(index, 16);
});

test('a public rendition exactly at the 5 MiB boundary keeps its variant and all bytes in R2', async t => {
    const put = t.mock.fn();
    const size = 5 * 1024 * 1024;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(Uint8Array.of(11));
            controller.enqueue(new Uint8Array(size - 2));
            controller.enqueue(Uint8Array.of(13));
            controller.close();
        },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'Content-Type': 'image/png' } }));
    const path = '/Images/primary.png?tag=summer&maxWidth=500';
    const r = await visit(path, {}, { get: async () => null, put });
    const [key, data] = put.mock.calls[0].arguments;
    assert.equal(key, 'node' + path);
    assert.equal(data.byteLength, size);
    assert.equal(new Uint8Array(data)[0], 11);
    assert.equal(new Uint8Array(data).at(-1), 13);
    assert.equal((await r.arrayBuffer()).byteLength, size);
});

test('an interrupted manifest read is a controlled upstream failure, not a consumed-stream exception', async t => {
    const body = new ReadableStream({ start(controller) { controller.error(new Error('interrupted')); } });
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } }));
    const r = await visit('/library/main.m3u8');
    assert.equal(r.status, 502);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await r.text(), /interrupted/);
});
