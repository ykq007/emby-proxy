import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1Sqlite } from './helpers/d1-sqlite.mjs';
import { ensureSchema, __resetSchemaReadyForTest } from '../src/db/schema.js';
import { handleSystem } from '../src/api/system.js';
import { handleStatusApi } from '../src/api/status.js';
import { loadStatusData } from '../src/status/page.js';
import { maybeRollupHourly } from '../src/probes/alerts.js';

const hour = 1800000000;
const start = hour + 1500;
async function setup(t, n) {
    let time = start;
    t.mock.method(Date, 'now', () => time * 1000);
    const env = { DB: createD1Sqlite(), ADMIN_TOKEN: 'fixture', EMBY_FETCH: async () => new Response(null) };
    const db = env.DB.db;
    t.after(() => { db.close(); __resetSchemaReadyForTest(); });
    __resetSchemaReadyForTest();
    await ensureSchema(env);
    const make = db.prepare('INSERT INTO routes(prefix,target,monitor_enabled) VALUES(?,?,1)');
    for (let i = 0; i < n; i++) make.run('n' + i, 'https://node.invalid');
    const call = async (path = '_probe_now') => {
        const url = new URL('https://fixture.invalid/api/' + path + '?key=fixture');
        const handler = path === 'status/probes' ? handleStatusApi : handleSystem;
        return handler(new Request(url), env, {}, url);
    };
    return { env, db, call, tick: () => { time += 60; } };
}

test('oldest due first across heartbeats: no starvation by recent, disabled or future rows', async t => {
    const { env, db, call, tick } = await setup(t, 30);
    db.exec("UPDATE routes SET monitor_enabled=0 WHERE prefix='n29'");
    db.exec("INSERT INTO emby_probes VALUES ('n0'," + start + ",1,4,200), ('n1'," + (start + 3600) + ",0,4,502)");
    for (const [checked, more] of [[12, true], [12, true], [4, false]]) {
        const res = await call();
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
        const body = await res.json();
        assert.equal(body.checked, checked);
        assert.equal(body.more, more);
        assert.equal(body.hops, checked);
        tick();
    }
    const fresh = await (await call()).json();
    assert.equal(fresh.skipped, 'fresh');
    assert.equal(fresh.age_s, 180);
    assert.equal(db.prepare('SELECT COUNT(DISTINCT prefix) AS n FROM emby_probes WHERE ts<=?').get(start + 180).n, 29);
    const { cards } = await loadStatusData(env, { prefix: 'n1' });
    assert.equal(cards.length, 1);
    assert.equal(cards[0].ok, true);
    assert.equal(cards[0].history.length, 1);
    tick();
    assert.equal((await (await call()).json()).checked, 12);
});

test('404 fallback followed by fail-only retry fits the per-tick fetch budget', async t => {
    const { env, call } = await setup(t, 12);
    const timer = setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 3000 ? 0 : ms, ...args));
    let requests = 0;
    env.EMBY_FETCH = async () => { requests++; return new Response(null, {status:404}); };
    const result = await (await call()).json();
    assert.equal(result.checked, 12);
    assert.equal(result.failed, 12);
    assert.equal(result.retried, 4);
    assert.equal(requests, 48);
    assert.equal(result.hops, requests);
});

test('rollup catches up closed hours and keeps 30 days; partial hour is counted once per window', async t => {
    const { env, db } = await setup(t, 1);
    const insert = db.prepare("INSERT INTO emby_probes VALUES ('n0',?,?,8,200)");
    for (const h of [1, 2, 3]) insert.run(hour - h * 3600, 1);
    insert.run(hour + 300, 0);
    const bucket = db.prepare("INSERT INTO emby_probe_hourly VALUES ('n0',?,1,0,2,2)");
    for (const age of [0, 9, 31]) bucket.run(hour - age * 86400);
    await maybeRollupHourly(env, start);
    await maybeRollupHourly(env, start + 1);
    const { cards: [card] } = await loadStatusData(env);
    assert.equal(card.avail_24h, 3 / 4);
    assert.equal(card.avail_7d, 3 / 4);
    assert.equal(card.avail_30d, 4 / 5);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM emby_probe_hourly').get().n, 5);
});

test('failed rollup does not advance the cursor; a fresh tick retries without re-probing', async t => {
    const { env, db, call } = await setup(t, 1);
    db.prepare("INSERT INTO emby_probes VALUES ('n0',?,1,8,200)").run(hour - 60);
    db.exec("CREATE TRIGGER no_rollup BEFORE INSERT ON emby_probe_hourly BEGIN SELECT RAISE(ABORT,'private-fixture'); END");
    const res = await call();
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /private-fixture/);
    db.exec('DROP TRIGGER no_rollup');
    let requests = 0;
    env.EMBY_FETCH = async () => { requests++; return new Response(null); };
    assert.equal((await (await call()).json()).skipped, 'fresh');
    assert.equal(requests, 0);
    assert.equal(db.prepare('SELECT ok_count FROM emby_probe_hourly').get().ok_count, 1);
});

test('probe write and status read errors do not become success, node failures or leaked storage errors', async t => {
    const { env, call } = await setup(t, 1);
    t.mock.method(env.DB, 'batch', async () => { throw new Error('private-fixture'); });
    for (const path of ['_probe_now', 'status/probes']) {
        const res = await call(path);
        assert.equal(res.status, 500);
        assert.doesNotMatch(await res.text(), /private-fixture/);
    }
});

test('per-view count refresh only visits a rotating batch of stale monitored nodes', async t => {
    const { env, db, tick } = await setup(t, 13);
    db.exec("UPDATE routes SET target=''");
    const prepare = env.DB.prepare;
    let visits = [];
    t.mock.method(env.DB, 'prepare', sql => {
        const stmt = prepare(sql);
        if (sql.includes('FROM routes WHERE prefix = ?')) {
            const bind = stmt.bind;
            stmt.bind = (...args) => { visits.push(args[0]); return bind(...args); };
        }
        return stmt;
    });
    const all = new Set();
    for (let i = 0; i < 8; i++) {
        visits = [];
        const jobs = [];
        await loadStatusData(env, { liveRefresh: true, ctx: { waitUntil: job => jobs.push(job) } });
        await Promise.all(jobs);
        assert.equal(visits.length, 6);
        visits.forEach(node => all.add(node));
        tick();
    }
    assert.equal(all.size, 13);
});

test('daily count callback distinguishes persisted, skipped and failed storage', async t => {
    const { env, db, call } = await setup(t, 2);
    db.exec("UPDATE routes SET custom_headers='X-Emby-Token: fixture' WHERE prefix='n0'");
    t.mock.method(globalThis, 'fetch', async url => Response.json(
        String(url).includes('ScheduledTasks') ? [] : { MovieCount: 3, SeriesCount: 2 }));
    const body = await (await call('_counts_now')).json();
    assert.equal(body.routes, 2);
    assert.equal(body.updated, 1);
    assert.equal(db.prepare('SELECT movies FROM emby_media_counts').get().movies, 3);
    db.exec("DELETE FROM emby_media_counts_live"); // make the next refresh due again
    t.mock.method(env.DB, 'batch', async () => { throw new Error('private-fixture'); });
    const res = await call('_counts_now');
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /private-fixture/);
});
