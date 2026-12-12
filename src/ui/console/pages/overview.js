import { html, render } from '../html.js';
import { api } from '../api.js';
import { confirm, on, setStatusLine, toast, toastError } from '../ui.js';
import { setCommands } from '../palette.js';
import { pageHash } from '../nav.js';
import {
    MODES, STATUS, ago, healthStats, healthVerdict, lastPlayTime, moveBefore, nodeStatus,
    pingView, probeBars, rttTone, sortNodes,
} from './overview-model.js';
import { inView, visibleSelection } from './overview-list.js';
import { openDetail, probesHtml, sparkHtml } from './overview-panel.js';

const MASK_KEY = 'emby_mask_prefix';
const readMask = () => { try { return localStorage.getItem(MASK_KEY) !== '0'; } catch { return true; } };

// The ⌘K node commands outlive the page; they reach the mounted page through this.
let openFromPalette = null;

export function mount(root, page) {
    const ac = new AbortController();
    const signal = ac.signal;
    const s = {
        routes: [], cards: new Map(), auth: new Map(), trends: null, pings: new Map(),
        traffic: null, rtt: null, edge: null, loadedAt: 0, error: null,
        query: '', filter: 'all', probeError: false, probedAt: 0, authError: false, mask: readMask(), selected: new Set(),
    };
    let panel = null;

    const shown = p => '/' + (s.mask ? '••••' : p);
    const nodeOf = route => {
        const card = s.cards.get(route.prefix) || null;
        return {
            route, card,
            auth: s.auth.get(route.prefix) || null,
            trend: s.trends?.get(route.prefix) || null,
            ping: s.pings.get(route.prefix),
            status: s.probeError && route.monitor_enabled !== 0 ? 'unknown' : nodeStatus(route, card),
            authError: s.authError,
        };
    };
    const nodes = () => s.routes.map(nodeOf);
    const visible = () => inView(sortNodes(nodes()), s.query, s.filter);
    const find = prefix => { const r = s.routes.find(x => x.prefix === prefix); return r && nodeOf(r); };

    render(root, html`
        <div class="readout ov-readout" hidden></div>
        <div class="ov-notice" hidden>
            <span role="status">探测数据读取失败，受监控的节点状态未知。</span>
            <button type="button" class="btn" data-action="refreshProbes">重试</button>
        </div>
        <div class="toolbar ov-toolbar" hidden>
            <input type="search" class="ov-search" data-input="search" aria-label="筛选节点" autocomplete="off"
                placeholder="${matchMedia('(min-width: 761px)').matches ? '筛选节点   /' : '筛选节点'}">
            <select data-change="filter" aria-label="按状态筛选">
                <option value="all">全部状态</option>
                <option value="down">离线</option>
                <option value="pending">待核实</option>
                <option value="online">在线</option>
                <option value="off">未监控</option>
            </select>
            <label class="ov-mask"><input type="checkbox" class="switch" data-change="mask" ${s.mask ? 'checked' : ''}>前缀打码</label>
            <span class="grow"></span>
            <button type="button" class="btn" data-action="pingAll">全局测速</button>
            <a class="btn pri" href="#nodes">添加节点</a>
        </div>
        <div class="toolbar ov-batch" hidden>
            <label class="ov-all"><input type="checkbox" data-change="all" aria-label="全选当前结果"><span class="num"></span></label>
            <select name="batchMode" aria-label="批量应用的反代模式">
                ${Object.entries(MODES).map(([k, m]) => html`<option value="${k}">${m.name}（${m.hint}）</option>`)}
            </select>
            <button type="button" class="btn pri" data-action="applyMode">应用到选中节点</button>
            <button type="button" class="btn" data-action="clearSel">取消选择</button>
        </div>
        <div class="ov-caption" hidden>
            <h2>节点 <span class="num muted ov-count"></span></h2>
            <span class="grow"></span>
            <span class="muted ov-updated"></span>
            <button type="button" class="ov-refresh" data-action="reload">刷新</button>
        </div>
        <div class="tbl-wrap" hidden>
            <table class="tbl ov-tbl" aria-label="节点状态及今日用量">
                <thead><tr>
                    <th class="c-cb" aria-label="选择"></th>
                    <th class="c-grip" aria-label="拖拽排序"></th>
                    <th>节点</th><th class="c-st">状态</th><th class="r">延迟</th><th class="c-pr">近 20 次探测</th>
                    <th class="r c-pl">今日播放</th><th class="r c-bw">今日流量</th><th class="c-tr">7 天流量</th>
                    <th class="c-lp">最近播放</th><th class="c-md">模式</th>
                </tr></thead>
                <tbody></tbody>
            </table>
        </div>
        <div class="ov-foot"></div>`);
    const $ = sel => root.querySelector(sel);
    const tbody = $('tbody');

    let statuses = '';
    function drawReadout() {
        const current = nodes();
        const next = current.map(n => n.status).join(',');
        // A tab left open can cross the freshness boundary without another request.
        if (statuses && next !== statuses) {
            drawRows();
            panel?.refresh();
        }
        statuses = next;
        const st = healthStats(current);
        const ready = s.loadedAt && !s.error && s.routes.length;
        $('.readout').hidden = !ready;
        const unavailable = s.probeError && st.monitored > 0;
        $('.ov-notice').hidden = !ready || !unavailable;
        if (!ready) {
            setStatusLine(s.error ? '节点读取失败' : s.loadedAt ? '暂无节点' : '正在读取', s.error ? 'err' : 'off');
            return;
        }
        const verdict = unavailable ? { text: '状态未知', level: 'warn' } : healthVerdict(st);
        setStatusLine(verdict.text, verdict.level);
        const pending = unavailable ? st.monitored : st.wait + st.stale;
        const traffic = s.traffic == null ? '…' : s.traffic;
        const edge = s.edge ? (s.edge.entryColo + (s.edge.egressColo && s.edge.egressColo !== s.edge.entryColo ? '→' + s.edge.egressColo : '')) : '';
        render($('.readout'), html`
            <div><div class="l">在线 / 监控中</div><div class="v num">${s.probeError || !st.monitored ? '—' : html`${st.online}<small>/ ${st.monitored}</small>`}</div></div>
            <div><div class="l">离线</div><div class="v num ${st.down.length ? 'err' : ''}">${s.probeError || !st.monitored ? '—' : st.down.length}</div></div>
            <div title="待探测、探测过期或状态未知"><div class="l">待核实</div><div class="v num ${pending ? 'warn' : ''}">${pending}</div></div>
            <div><div class="l">边缘延迟</div><div class="v num" title="${s.edge ? `访客入口 ${s.edge.entryCountry} ${s.edge.entryCity || ''} (${s.edge.entryColo}) · Worker 落地 ${s.edge.egressColo}` : '你到 Cloudflare 边缘'}">${
                s.rtt == null ? '…' : s.rtt === 'err' ? html`<span class="st err">断连</span>` : html`<span class="st ${rttTone(s.rtt)}">${s.rtt}</span><small>ms<span class="ov-edge">${edge ? ' · ' + edge : ''}</span></small>`}</div></div>
            <div><div class="l">今日流量</div><div class="v num">${/\d/.test(traffic) ? traffic : html`<small class="ov-na">${traffic}</small>`}</div></div>
            <div><div class="l">今日播放</div><div class="v num">${s.loadedAt ? s.routes.reduce((n, r) => n + (r.todayReqs | 0), 0) : '…'}</div></div>`);
    }

    function drawUpdated() {
        const el = $('.ov-updated');
        const ts = s.probedAt;
        el.textContent = ts ? '状态更新于 ' + ago(ts) : '';
        el.classList.toggle('ov-stale', !ts || Date.now() - ts >= 300e3);
    }

    const pingCell = n => {
        const p = pingView(n.ping);
        return html`<button type="button" class="ov-ping st ${p.cls}" data-action="ping" aria-label="${p.text}，重新测速：${n.route.remark || '未命名媒体库'}" title="点击重新测速">${p.text}</button>`;
    };

    function rowHtml(n) {
        const r = n.route;
        const st = STATUS[n.status] || { cls: 'warn', label: '状态未知' };
        const played = lastPlayTime(r.last_play);
        return html`<tr class="clickable" data-action="open" data-prefix="${r.prefix}">
            <td class="c-cb"><label class="ov-cb" data-action="noop"><input type="checkbox" data-change="pick" ${s.selected.has(r.prefix) ? 'checked' : ''} aria-label="选择 ${r.remark || '未命名媒体库'}"></label></td>
            <td class="c-grip"><span class="grip" title="拖拽排序" aria-hidden="true">⠿</span></td>
            <td class="c-nm"><button type="button" class="ov-name" data-action="open" title="${r.remark || '未命名媒体库'}"><span>${r.remark || '未命名媒体库'}</span><span class="num faint ov-pfx">${shown(r.prefix)}</span></button><span class="st ${st.cls} ov-mst"><i></i>${st.label}</span></td>
            <td class="c-st"><span class="st ${st.cls}"><i></i>${st.label}</span></td>
            <td class="c-rtt r num" data-ping="${r.prefix}">${pingCell(n)}</td>
            <td class="c-pr">${n.card ? probesHtml(probeBars(n.card.history)) : html`<span class="faint">—</span>`}</td>
            <td class="c-pl r num">${r.todayReqs | 0}</td>
            <td class="c-bw r num">${r.todayBandwidth || '—'}</td>
            <td class="c-tr">${sparkHtml(n.trend, 72, 18)}</td>
            <td class="c-lp muted" title="${r.last_play || ''}">${ago(played) || '—'}</td>
            <td class="c-md muted">${MODES[r.mode]?.name || '未知'}</td>
        </tr>`;
    }

    function drawRows() {
        const ready = s.loadedAt && !s.error && s.routes.length;
        const list = ready ? visible() : [];
        s.selected = visibleSelection(s.selected, list);
        $('.ov-toolbar').hidden = $('.ov-caption').hidden = !ready;
        $('.ov-count').textContent = list.length === s.routes.length ? list.length : list.length + ' / ' + s.routes.length;
        $('.tbl-wrap').hidden = !list.length;
        $('.ov-tbl').classList.toggle('no-trend', !s.trends);
        $('.ov-tbl').classList.toggle('masked', s.mask);
        const focus = document.activeElement;
        const row = tbody.contains(focus) && focus.closest('tr');
        render(tbody, list.map(rowHtml));
        if (row) {
            const target = focus.matches('input') ? 'input' : focus.matches('.ov-name') ? '.ov-name' : '.ov-ping';
            tbody.querySelector(`tr[data-prefix="${CSS.escape(row.dataset.prefix)}"] ${target}`)?.focus({ preventScroll: true });
        }
        const foot = $('.ov-foot');
        if (s.error) render(foot, html`<div class="empty err" role="alert"><b>读取节点列表失败</b><span>暂时无法获取节点。请检查连接后重试。</span><button type="button" class="btn" data-action="reload">重试</button></div>`);
        else if (!s.loadedAt) render(foot, html`<div class="empty" role="status">正在读取节点…</div>`);
        else if (!s.routes.length) render(foot, html`<div class="empty"><b>还没有反代节点</b><span>添加第一个节点后，可在这里查看探测结果和今日用量。</span><a class="btn pri" href="#nodes">添加节点</a></div>`);
        else if (!list.length) render(foot, html`<div class="empty"><b>没有匹配的节点</b><button type="button" class="btn" data-action="clearSearch">清除筛选</button></div>`);
        else render(foot, '');
        drawBatch();
    }

    function drawBatch() {
        const n = s.selected.size;
        $('.ov-batch').hidden = n === 0;
        const count = tbody.rows.length;
        $('.ov-all span').textContent = `已选 ${n} / ${count}`;
        const all = $('.ov-all input');
        all.checked = n > 0 && n === count;
        all.indeterminate = n > 0 && n < count;
    }

    function draw() {
        if (signal.aborted) return;
        statuses = '';
        drawReadout();
        drawRows();
        drawUpdated();
        panel?.refresh();
        setCommands('overview', s.routes.map(r => ({
            label: r.remark || '未命名媒体库',
            hint: s.mask ? '节点' : '节点 /' + r.prefix,
            run: () => openFromPalette ? openFromPalette(r.prefix) : (location.hash = pageHash('overview', r.prefix)),
        })));
    }

    async function loadRoutes() {
        const [routes, auth] = await Promise.all([
            api('/api/routes', { signal }),
            api('/api/status/auth-state', { signal }).catch(() => null),
        ]);
        if (!Array.isArray(routes)) throw new Error('节点数据格式异常');
        s.routes = routes;
        s.authError = !Array.isArray(auth?.items);
        s.auth = new Map((s.authError ? [] : auth.items).map(a => [a.prefix, a]));
        const known = new Set(s.routes.map(r => r.prefix));
        s.selected.forEach(p => { if (!known.has(p)) s.selected.delete(p); });
    }

    // The probe endpoint also starts a background media count refresh, so call it only when the
    // probe view is needed, not for a config refresh.
    async function loadProbes() {
        const p = await api('/api/status/probes', { signal }).catch(() => null);
        s.probeError = !Array.isArray(p?.cards);
        s.cards = new Map((s.probeError ? [] : p.cards).map(c => [c.prefix, c]));
        s.probedAt = s.probeError ? 0 : Date.now();
    }

    async function load(parts = [loadRoutes, loadProbes]) {
        try {
            await Promise.all(parts.map(f => f()));
            if (parts.includes(loadRoutes)) {
                s.error = null;
                s.loadedAt = Date.now();
            }
        } catch (err) {
            if (signal.aborted) return;
            s.error = err.message;
        }
        draw();
    }

    async function ping(prefix) {
        const r = s.routes.find(x => x.prefix === prefix);
        if (!r) return;
        s.pings.delete(prefix);
        drawPing(prefix);
        try {
            const d = await api('/api/ping-node?url=' + encodeURIComponent(r.target.split(',')[0].trim()), { signal });
            s.pings.set(prefix, typeof d?.ms === 'number' ? d.ms : -1);
        } catch {
            if (signal.aborted) return;
            s.pings.set(prefix, 'err');
        }
        drawPing(prefix);
    }

    // Only the delay cell changes, so a ping never re-renders rows under an active drag.
    function drawPing(prefix) {
        const cell = tbody.querySelector(`[data-ping="${CSS.escape(prefix)}"]`);
        const n = find(prefix);
        if (cell && n) {
            const focused = cell.contains(document.activeElement);
            render(cell, pingCell(n));
            if (focused) cell.firstElementChild.focus({ preventScroll: true });
        }
        if (panel?.prefix === prefix) panel.refresh();
    }

    function pingAll(stagger) {
        s.routes.forEach((r, i) => setTimeout(() => { if (!signal.aborted) ping(r.prefix); }, i * stagger));
    }

    async function measureRtt() {
        const t0 = performance.now();
        try {
            await fetch('/__client_rtt__?t=' + Date.now(), { cache: 'no-store', signal });
            s.rtt = Math.round(performance.now() - t0);
        } catch {
            if (signal.aborted) return;
            s.rtt = 'err';
        }
        drawReadout();
    }

    let rttTimer = null;
    const startRtt = () => { if (!rttTimer) { measureRtt(); rttTimer = setInterval(measureRtt, 3000); } };
    const stopRtt = () => { clearInterval(rttTimer); rttTimer = null; };
    // A console left open all day should not probe from a background tab.
    const onVisibility = () => (document.hidden ? stopRtt() : startRtt());

    function openPanelFor(prefix) {
        if (!find(prefix)) return;
        panel?.close();
        panel = openDetail({
            find, shown, ping,
            reload: () => load(),
            refreshConfig: () => load([loadRoutes]),
            refreshProbes: () => load([loadProbes]),
        }, prefix);
        panel.addEventListener('close', () => {
            panel = null;
            if (location.hash !== '#overview' && location.hash.startsWith('#overview/')) history.replaceState(null, '', '#overview');
        });
    }

    async function saveOrder(evt) {
        const order = moveBefore(s.routes.map(r => r.prefix), evt.item.dataset.prefix, evt.item.nextElementSibling?.dataset.prefix);
        const byPrefix = new Map(s.routes.map(r => [r.prefix, r]));
        s.routes = order.map(p => byPrefix.get(p));
        draw();
        try {
            await api('/api/routes/reorder', { method: 'POST', body: order.map((prefix, sort_order) => ({ prefix, sort_order })) });
            toast('排序已保存');
        } catch (err) {
            toastError(err);
            load([loadRoutes]);
        }
    }

    async function applyMode() {
        const mode = $('[name="batchMode"]').value;
        const picked = new Set(s.selected);
        if (!await confirm({ title: `把 ${picked.size} 个节点切换为「${MODES[mode].name}」模式？`, ok: '应用' })) return;
        try {
            const fresh = await api('/api/routes', { signal });
            await Promise.all(fresh.filter(r => picked.has(r.prefix))
                .map(r => api('/api/routes', { method: 'POST', body: { ...r, oldPrefix: r.prefix, mode } })));
            toast(`已修改 ${picked.size} 个节点的模式`);
            s.selected.clear();
        } catch (err) {
            toastError(err);
        }
        load([loadRoutes]);
    }

    async function refresh(el, parts) {
        if (el.getAttribute('aria-disabled') === 'true') return;
        el.setAttribute('aria-disabled', 'true');
        el.textContent = '读取中';
        await load(parts);
        if (signal.aborted) return;
        el.removeAttribute('aria-disabled');
        el.textContent = el.matches('.ov-refresh') ? '刷新' : '重试';
        if (document.activeElement === document.body || document.activeElement === el) {
            root.querySelector('.ov-foot button, .ov-foot a, .ov-notice:not([hidden]) button, .ov-caption:not([hidden]) button')?.focus();
        }
    }

    const offClick = on(root, {
        open: el => openPanelFor(el.closest('tr').dataset.prefix),
        ping: el => ping(el.closest('tr').dataset.prefix),
        noop: () => {},
        pingAll: () => {
            if (!s.routes.length) return toast('没有可供测速的节点');
            toast('正在对所有节点测速');
            pingAll(200);
        },
        reload: el => refresh(el, [loadRoutes, loadProbes]),
        refreshProbes: el => refresh(el, [loadProbes]),
        clearSearch: () => {
            $('.ov-search').value = s.query = '';
            $('[data-change="filter"]').value = s.filter = 'all';
            drawRows();
            $('.ov-search').focus();
        },
        clearSel: () => { s.selected.clear(); drawRows(); $('.ov-search').focus(); },
        applyMode,
    });
    const offChange = on(root, {
        filter: el => { s.filter = el.value; drawRows(); },
        mask: el => {
            s.mask = el.checked;
            try { localStorage.setItem(MASK_KEY, s.mask ? '1' : '0'); } catch { /* private mode */ }
            draw();
        },
        pick: el => {
            const p = el.closest('tr').dataset.prefix;
            if (el.checked) s.selected.add(p); else s.selected.delete(p);
            drawBatch();
        },
        all: el => {
            s.selected = new Set(el.checked ? visible().map(n => n.route.prefix) : []);
            drawRows();
        },
    }, 'change');
    const offInput = on(root, { search: el => { s.query = el.value.trim(); drawRows(); } }, 'input');

    const onKey = e => {
        if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.target.closest?.('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
        e.preventDefault();
        if (!$('.ov-toolbar').hidden) $('.ov-search').focus();
    };
    addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) startRtt();
    const agoTimer = setInterval(() => { if (!document.hidden) drawUpdated(); }, 10000);
    const sortable = window.Sortable?.create(tbody, { handle: '.grip', animation: 150, onEnd: saveOrder });
    openFromPalette = openPanelFor;

    draw();
    load().then(() => {
        if (signal.aborted) return;
        pingAll(500);
        if (page.arg) openPanelFor(page.arg);
    });
    api('/api/analytics', { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
        .then(d => { s.traffic = d.trafficToday || '未知'; })
        .catch(() => { s.traffic = '获取失败'; })
        .finally(() => { if (!signal.aborted) drawReadout(); });
    api('/api/route-trends?days=7', { signal })
        .then(d => { if (d?.ok) { s.trends = new Map(d.items.map(i => [i.prefix, i.bytes])); draw(); } })
        .catch(() => {});
    api('/api/edge-info', { signal })
        .then(d => { if (d?.success) { s.edge = d; drawReadout(); } })
        .catch(() => {});

    return () => {
        ac.abort();
        stopRtt();
        clearInterval(agoTimer);
        removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVisibility);
        offClick(); offChange(); offInput();
        sortable?.destroy();
        panel?.close();
        setStatusLine('');
        openFromPalette = null;
    };
}
