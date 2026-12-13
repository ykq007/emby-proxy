import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1Sqlite } from './helpers/d1-sqlite.mjs';
import { ensureSchema, __resetSchemaReadyForTest } from '../src/db/schema.js';
import { acquireSlot, holdSlot, __resetSlotsForTest, releaseSlot } from '../src/viewers/limits.js';
import { buildNextUp, loadRows } from '../src/viewers/watch.js';

const viewer = { viewerId: 'v', quota: 1, prefix: 'alpha' };
const at = 1_000_000;
const stream = '/Videos/film/stream.mp4';

async function fixture(t, cap = 1) {
    __resetSchemaReadyForTest();
    __resetSlotsForTest();
    const env = { DB: createD1Sqlite() };
    t.after(() => env.DB.db.close());
    await ensureSchema(env);
    env.DB.db.prepare("INSERT INTO routes(prefix, target, max_concurrent) VALUES ('alpha', 'https://node.test', ?)").run(cap);
    return env;
}

test('one transaction admits a stream, subsequent segments skip D1 for 30s, prechecks never shorten a stream', async t => {
    const env = await fixture(t);
    const batch = t.mock.method(env.DB, 'batch');
    const get = () => env.DB.db.prepare('SELECT heartbeat_at, item_id FROM playback_slots').get();
    assert.equal(await holdSlot(env, viewer, 'a', 'movie', stream, at), null);
    assert.equal(get().heartbeat_at, at);
    assert.equal(await holdSlot(env, viewer, 'a', 'movie', stream, at + 29999), null);
    assert.equal(batch.mock.callCount(), 1);
    assert.equal(await holdSlot(env, viewer, 'a', 'movie', stream, at + 30000), null);
    assert.equal(await acquireSlot(env, viewer, 'a', 'next', at + 30001), null);
    assert.equal(get().item_id, 'next');
    assert.equal(get().heartbeat_at, at + 30000);
    assert.equal(batch.mock.callCount(), 3);
    assert.equal((await acquireSlot(env, viewer, 'b', 'next', at + 210000)).status, 429);
    assert.equal(await acquireSlot(env, viewer, 'b', 'next', at + 210001), null);
    assert.equal((await acquireSlot(env, viewer, 'c', 'film', at + 270001)).status, 429);
    assert.equal(await acquireSlot(env, viewer, 'c', 'film', at + 270002), null);
});

test('unlimited capacity stays unlimited, failed batches roll back pruning and never grant a cached hold', async t => {
    const env = await fixture(t, 0);
    const unbounded = { ...viewer, quota: 0 };
    for (const device of ['a', 'b', 'c']) assert.equal(await acquireSlot(env, unbounded, device, device, at), null);
    const count = () => env.DB.db.prepare('SELECT COUNT(*) AS n FROM playback_slots').get().n;
    assert.equal(count(), 3);
    env.DB.db.exec("CREATE TRIGGER reject_claim BEFORE INSERT ON playback_slots BEGIN SELECT RAISE(ABORT, 'reject'); END");
    await assert.rejects(holdSlot(env, viewer, 'x', 'x', stream, at + 180001), /reject/);
    assert.equal(count(), 3);
    env.DB.db.exec('DROP TRIGGER reject_claim');
    assert.equal(await holdSlot(env, viewer, 'x', 'x', stream, at + 180002), null);
    assert.equal(count(), 1);
    await releaseSlot(env, viewer, 'x');
    const batch = t.mock.method(env.DB, 'batch', async () => [{ success: true }, { success: false }]);
    await assert.rejects(holdSlot(env, viewer, 'x', 'x', stream, at + 180003), /reservation failed/);
    batch.mock.restore();
    assert.equal(count(), 0);
});

test('large watch overlays batch at most eight 90-ID statements per trip without mixing viewers or aliases', async t => {
    const env = await fixture(t);
    const insert = env.DB.db.prepare('INSERT INTO watch_state(viewer_id, prefix, item_id, played) VALUES (?,?,?,?)');
    const ids = Array.from({ length: 1000 }, (_, i) => String(i));
    for (const id of ids) insert.run('v', 'alpha', id, 1);
    insert.run('other', 'alpha', '0', 0);
    insert.run('v', 'other', '999', 0);
    const batch = t.mock.method(env.DB, 'batch');
    const rows = await loadRows(env, viewer, [...ids, ...ids, 'absent']);
    assert.equal(rows.size, 1000);
    assert.ok([...rows.values()].every(r => r.played === 1));
    assert.deepEqual(batch.mock.calls.map(c => c.arguments[0].length), [8, 4]);
    assert.equal((await loadRows(env, viewer, [])).size, 0);
});

test('Next Up keeps the latest rewatch, skips previously played episodes and excludes hidden series', async t => {
    const env = await fixture(t);
    const seed = env.DB.db.prepare(`INSERT INTO watch_state
        (viewer_id, prefix, item_id, item_type, series_id, parent_index, index_number, played, last_played, resume_hidden)
        VALUES ('v', 'alpha', ?, 'Episode', ?, 1, ?, 1, ?, ?)`);
    const eps = Array.from({ length: 1001 }, (_, i) => ({ Id: String(i + 1), ParentIndexNumber: 1, IndexNumber: i + 1 }));
    for (const ep of eps.slice(0, -1)) seed.run(ep.Id, 's', ep.IndexNumber, ep.IndexNumber === 10 ? 12345 : 1, 0);
    seed.run('hidden', 'skip', 1, 99999, 1);
    const res = await buildNextUp(env, viewer, new URLSearchParams(), async id => {
        assert.equal(id, 's');
        return eps;
    });
    assert.deepEqual(res.Items, [eps.at(-1)]);
});
