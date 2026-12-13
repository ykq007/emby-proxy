// Use two built trees: node --expose-gc scripts/bench-proxy.mjs /path/to/baseline
// Both run locally with the same synthetic fetch and in-memory SQLite. No actual node, account or network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createD1Sqlite } from '../test/helpers/d1-sqlite.mjs';

const rounds = 9;
const cpu = process.threadCpuUsage?.bind(process) ?? process.cpuUsage.bind(process);
const median = samples => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const viewer = { viewerId: 'viewer', prefix: 'node', quota: 1 };
const route = { prefix: viewer.prefix, target: 'https://node.test', mode: 'off', cache_img: 'on' };
const segment = '/Videos/item/hls/segment.m4s';
const bytes = Uint8Array.of(0, 1, 2, 3);
let upstream = 0;
globalThis.fetch = async req => {
    assert.ok(req.url.startsWith('https://node.test/'));
    upstream++;
    return new Response(bytes, {
        status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/1024' },
    });
};

async function setup(path) {
    const load = file => import(pathToFileURL(resolve(path, file)));
    const { default: worker } = await load('src/index.js');
    const { ensureSchema } = await load('src/db/schema.js');
    const { acquireSlot, holdSlot } = await load('src/viewers/limits.js');
    const { buildNextUp, loadRows } = await load('src/viewers/watch.js');
    const { getConfig, __resetConfigCache } = await load('src/proxy/config-cache.js');
    const bundle = readFileSync(resolve(path, 'worker.js'));
    const DB = createD1Sqlite(), env = { DB, ADMIN_TOKEN: crypto.randomUUID() };
    await ensureSchema(env);
    DB.db.prepare('INSERT INTO routes(prefix, target, max_concurrent) VALUES (?, ?, 1)').run(route.prefix, route.target);
    const trips = {};
    // Count calls across the binding, not SQL statements inside a batch.
    let count = 0;
    const batch = DB.batch.bind(DB);
    const prepare = DB.prepare.bind(DB);
    DB.prepare = sql => {
        const raw = prepare(sql);
        return { bind(...args) {
            raw.bind(...args);
            return {
                raw,
                ...Object.fromEntries(['all', 'run', 'first'].map(k => [k, () => { count++; return raw[k](); }])),
            };
        } };
    };
    DB.batch = statements => { count++; return batch(statements.map(s => s.raw)); };
    const check = async (key, fn) => {
        count = 0;
        await fn();
        trips[key] = count;
    };
    // The Node SQLite adapter cannot overlap transactions; use the same prepared
    // statements but serialize simulated D1 calls, just for the cold fan-out count.
    const original = DB.batch;
    let tail = Promise.resolve();
    DB.batch = statements => { tail = tail.then(() => original(statements)); return tail; };
    __resetConfigCache();
    await check('configBurst16', async () => {
        const loaded = await Promise.all(Array.from({ length: 16 }, () => getConfig(env)));
        assert.ok(loaded.every(r => r.config.routesMap.get('node').target === route.target));
    });
    DB.batch = original;
    await check('playbackInfo', async () => assert.equal(await acquireSlot(env, viewer, 'device', 'item'), null));
    await check('streamHold', async () => assert.equal(await holdSlot(env, viewer, 'device', 'item', segment), null));
    await check('warmHold', async () => assert.equal(await holdSlot(env, viewer, 'device', 'item', segment), null));
    const seed = DB.db.prepare(`INSERT INTO watch_state
        (viewer_id, prefix, item_id, item_type, series_id, parent_index, index_number, played, last_played)
        VALUES ('viewer', 'node', ?, 'Episode', 'series', 1, ?, 1, ?)`);
    const episodes = Array.from({ length: 2001 }, (_, i) => ({ Id: String(i + 1), ParentIndexNumber: 1, IndexNumber: i + 1 }));
    for (const ep of episodes.slice(0, -1)) seed.run(ep.Id, ep.IndexNumber, ep.IndexNumber);
    await check('watch1000', async () => {
        const rows = await loadRows(env, viewer, episodes.slice(0, 1000).map(ep => ep.Id));
        assert.equal(rows.size, 1000);
    });
    const params = new URLSearchParams();
    const nextUp = async () => {
        const next = await buildNextUp(env, viewer, params, async () => episodes);
        assert.equal(next.Items[0]?.Id, '2001');
    };
    const fetchRange = async () => {
        const req = new Request('https://proxy.test/node' + segment + '?part=7', {
            headers: { Range: 'bytes=0-3', 'User-Agent': 'Hills/1.9.1' },
        });
        const response = await worker.fetch(req, env, {});
        assert.equal(response.status, 206);
        assert.equal((await response.arrayBuffer()).byteLength, 4);
    };
    const URLClass = globalThis.URL;
    let parses = 0;
    globalThis.URL = class extends URLClass { constructor(...args) { super(...args); parses++; } };
    const before = upstream;
    try { await check('warmRange', fetchRange); } finally { globalThis.URL = URLClass; }
    const counters = { trips, warmRangeUpstream: upstream - before, explicitUrlConstructions: parses,
        workerBytes: bundle.length, gzipBytes: gzipSync(bundle).length };
    return { counters, fetchRange, nextUp, close: () => DB.db.close() };
}

async function measure(fn, n) {
    global.gc?.();
    const initial = cpu(), start = performance.now(), samples = [];
    for (let i = 0; i < n; i++) {
        const t = performance.now();
        await fn();
        samples.push(1000 * (performance.now() - t));
    }
    const ms = performance.now() - start;
    const { user, system } = cpu(initial);
    samples.sort((a, b) => a - b);
    return { p50us: samples[Math.floor(n / 2)], p95us: samples[Math.floor(.95 * n)],
        perSecond: 1000 * n / ms, cpuUs: (user + system) / n };
}

if (!process.argv[2]) throw new Error('Supply a built baseline tree as the first argument.');
const trees = { base: await setup(process.argv[2]), candidate: await setup('.') };
console.log(JSON.stringify({ node: process.version, rounds, cpu: process.threadCpuUsage ? 'main thread' : 'process' }));
for (const [label, tree] of Object.entries(trees)) console.log(label, JSON.stringify(tree.counters));
for (const [task, n] of [['fetchRange', 2000], ['nextUp', 20]]) {
    const results = { base: [], candidate: [] };
    for (const tree of Object.values(trees)) await measure(tree[task], n);
    for (let i = 0; i < rounds; i++) {
        const entries = Object.entries(trees);
        for (const [label, tree] of i % 2 ? entries.reverse() : entries) results[label].push(await measure(tree[task], n));
    }
    for (const [label, values] of Object.entries(results)) {
        const summary = Object.fromEntries(Object.keys(values[0]).map(k => [k, +median(values.map(v => v[k])).toFixed(2)]));
        console.log(task, label, n, JSON.stringify(summary));
    }
}
for (const tree of Object.values(trees)) tree.close();
