// Run after npm run build. Uses an ephemeral, local workerd + D1, never Wrangler credentials or real Emby nodes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { encryptToken } from '../src/emby/tokens.js';
import { issueToken } from '../src/viewers/store.js';

const bindings = { ADMIN_TOKEN: randomUUID(), DEBUG_TIMING: '1' };
const calls = [];
const mf = new Miniflare({
    modules: true, scriptPath: process.argv[2] ?? 'worker.js', compatibilityDate: '2025-09-01',
    bindings, d1Databases: ['DB'], r2Buckets: ['POSTER_CACHE'],
    outboundService: request => {
        assert.equal(new URL(request.url).hostname, 'node.test');
        calls.push(request.method);
        assert.equal(request.headers.get('range'), 'bytes=2-3');
        return new Response(Uint8Array.of(2, 3), {
            status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 2-3/8' },
        });
    },
});
const base = 'https://proxy.test';
try {
    const ready = await mf.dispatchFetch(base + '/__client_rtt__');
    assert.equal(ready.status, 204);
    const DB = await mf.getD1Database('DB');
    const env = { ...bindings, DB };
    await DB.prepare("INSERT INTO routes(prefix, target, max_concurrent, viewers_enabled) VALUES ('node','https://node.test',1,1)").run();
    const tokens = [];
    for (const id of ['first', 'second']) {
        await DB.prepare("INSERT INTO viewers(id, username, password, enabled, created_at) VALUES (?, ?, '', 1, 0)").bind(id, id).run();
        await DB.prepare("INSERT INTO viewer_access(viewer_id, prefix, quota) VALUES (?, 'node', 1)").bind(id).run();
        const session = await encryptToken(env, 'node', JSON.stringify({ userId: 'local', token: randomUUID(), ident: { deviceId: id } }));
        await DB.prepare("INSERT INTO viewer_device_sessions(prefix, device_id, blob) VALUES ('node', ?, ?)").bind(id, session).run();
        tokens.push(await issueToken(env, id, 'node', id));
    }
    const fetchSegment = token => mf.dispatchFetch(base + '/node/Videos/item/stream.mp4', {
        headers: { 'X-Emby-Token': token, 'Range': 'bytes=2-3', 'User-Agent': 'Hills/1.9.1' },
    });
    const contenders = await Promise.all(tokens.map(fetchSegment));
    assert.deepEqual(contenders.map(r => r.status).sort(), [206, 429]);
    const winner = contenders.findIndex(r => r.status === 206);
    for (const response of contenders) await response.arrayBuffer();
    assert.equal(calls.length, 1);
    const row = await DB.prepare("SELECT COUNT(*) AS n FROM playback_slots WHERE prefix='node'").first();
    assert.equal(row?.n, 1);
    const warm = await fetchSegment(tokens[winner]);
    assert.equal(warm.status, 206);
    assert.match(warm.headers.get('server-timing') ?? '', /desc="hit"/);
    assert.equal(warm.headers.get('content-range'), 'bytes 2-3/8');
    assert.equal(warm.headers.get('cache-control'), 'no-store');
    assert.deepEqual([...new Uint8Array(await warm.arrayBuffer())], [2, 3]);
    assert.equal(calls.length, 2);
    console.log('PASS: local Worker schema, D1 contention (206 + 429), one slot, warm config, Range bytes and no-store.');
} finally {
    await mf.dispose();
}
