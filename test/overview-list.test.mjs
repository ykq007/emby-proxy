import test from 'node:test';
import assert from 'node:assert/strict';
import { inView, visibleSelection, probeSummary } from '../src/ui/console/pages/overview-model.js';

const sample = ['down', 'live', 'up', 'stale', 'wait', 'off', 'unknown'].map((status, i) => ({
    status, route: { prefix: 's' + i, remark: '节点' + i, group_name: i % 2 ? '东区' : '西区' },
}));

test('状态筛选将过期、无数据和读取失败与明确离线分开', () => {
    const statuses = filter => inView(sample, '', filter).map(n => n.status);
    assert.deepEqual(statuses('online'), ['live', 'up']);
    assert.deepEqual(statuses('down'), ['down']);
    assert.deepEqual(statuses('off'), ['off']);
    assert.deepEqual(statuses('pending'), ['stale', 'wait', 'unknown']);
    assert.deepEqual(inView(sample, '东区', 'pending'), [sample[3]]);
    assert.deepEqual(inView(sample, 'S4', 'all'), [sample[4]]);
    assert.deepEqual(inView(sample, '节点4', 'online'), []);
});

test('筛选后不保留隐藏节点的批量操作权限', () => {
    const selected = new Set(['s0', 's1', 's3']);
    const shown = inView(sample, '东区', 'online');
    assert.deepEqual([...visibleSelection(selected, shown)], ['s1']);
    assert.equal(visibleSelection(selected, []).size, 0);
});

test('探测条同时提供不依赖颜色的统计', () => {
    assert.equal(probeSummary(['n', 'n', '', 's', 'f']), '最近 5 格：正常 1，慢 1，失败 1，无记录 2');
});
