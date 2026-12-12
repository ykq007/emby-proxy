// Filtering never changes the meaning of health, only which rows are visible.
export function inView(nodes, query, filter) {
    const q = query.toLowerCase();
    return nodes.filter(({ status, route }) => {
        if (filter === 'online' && status !== 'up' && status !== 'live') return false;
        if (filter === 'pending' && !['wait', 'stale', 'unknown'].includes(status)) return false;
        if (['off', 'down'].includes(filter) && status !== filter) return false;
        return !q || [route.remark, route.prefix, route.group_name].join(' ').toLowerCase().includes(q);
    });
}

// An operator should not apply a batch command to rows that vanished under a filter.
export function visibleSelection(selected, rows) {
    return new Set(rows.map(n => n.route.prefix).filter(p => selected.has(p)));
}

export function probeSummary(bars) {
    const count = code => bars.filter(b => b === code).length;
    return `最近 ${bars.length} 格：正常 ${count('')}，慢 ${count('s')}，失败 ${count('f')}，无记录 ${count('n')}`;
}
