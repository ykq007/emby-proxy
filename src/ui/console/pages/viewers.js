import { html, render } from '../html.js';
import { api, confirm, on, openPanel, toast, toastError, openModal } from '../ui.js';

export function usedByNode(viewers) {
    const used = {};
    for (const v of viewers) for (const a of v.access) used[a.prefix] = (used[a.prefix] || 0) + a.quota;
    return used;
}
export function matrixColumns(nodes, viewers) {
    const granted = new Set(viewers.flatMap(v => v.access.map(a => a.prefix)));
    return nodes.filter(n => n.viewers_enabled || granted.has(n.prefix));
}
export const quotaRoom = (node, used, current = 0) =>
    node.max_concurrent ? node.max_concurrent - ((used[node.prefix] || 0) - current) : 0;
export const isFull = (node, used) => node.max_concurrent > 0 && (used[node.prefix] || 0) >= node.max_concurrent;

const nodeName = n => html`${n.remark || n.prefix} <span class="faint num">/${n.prefix}</span>`;

export function mount(root) {
    let data = { viewers: [], nodes: [] };
    let createOpen = false;
    const libs = new Map();

    async function load() {
        try { data = await api('/api/viewers'); }
        catch (err) { render(root, html`<div class="empty err" role="alert"><b>读取失败</b><span>${err.message}</span><button type="button" class="btn" data-action="reload">重试</button></div>`); return; }
        draw();
    }

    function draw() {
        const used = usedByNode(data.viewers);
        const cols = matrixColumns(data.nodes, data.viewers);
        const open = createOpen || !data.viewers.length;
        render(root, html`
            <section class="sec">
                <div class="sec-head">
                    <h2>账号</h2><span class="muted num">${data.viewers.length ? data.viewers.length + ' 个' : ''}</span><span class="grow"></span>
                    <button type="button" class="btn pri sm" data-action="toggleCreate" aria-expanded="${open}" aria-controls="vwCreate">新建账号</button>
                </div>
                <form class="fields vw-create" id="vwCreate" data-submit="create" ${open ? '' : 'hidden'}>
                    <label class="field"><span>用户名</span><input name="username" required pattern="[\\w.@\\-]{1,64}" autocomplete="off" placeholder="alice"></label>
                    <label class="field"><span>密码</span><input name="password" type="password" required minlength="6" autocomplete="new-password" placeholder="至少 6 位"></label>
                    <div class="vw-create-act"><button class="btn pri">创建</button></div>
                </form>
                ${data.viewers.length ? html`
                <div class="tbl-wrap"><table class="tbl vw-tbl">
                    <thead><tr><th>用户名</th><th>状态</th><th class="r">操作</th></tr></thead>
                    <tbody>${data.viewers.map(v => html`<tr>
                        <td><span class="num">${v.username}</span></td>
                        <td><label class="vw-hit"><input type="checkbox" class="switch" data-change="toggleViewer" data-id="${v.id}" ${v.enabled ? 'checked' : ''} aria-label="启用 ${v.username}"></label></td>
                        <td class="r"><button type="button" class="btn sm" data-action="password" data-id="${v.id}">改密码</button> <button type="button" class="btn sm danger" data-action="remove" data-id="${v.id}">删除</button></td>
                    </tr>`)}</tbody>
                </table></div>` : html`<p class="muted">还没有观看账号。创建一个后，在下面按节点分配。</p>`}
            </section>
            <section class="sec">
                <div class="sec-head"><h2>观看权限</h2><p>${cols.length ? '点一个格子设置并发配额或隐藏媒体库。' : '先在下面为至少一个节点开启观看账号，才能分配权限。'}</p></div>
                ${data.viewers.length && cols.length ? html`
                <div class="vw-matrix">${data.viewers.map(v => html`
                    <div class="vw-row">
                        <div class="vw-user num">${v.username}${v.enabled ? '' : html` <span class="faint">已停用</span>`}</div>
                        <div class="vw-grid">${cols.map(n => {
                            const a = v.access.find(x => x.prefix === n.prefix);
                            const off = !n.viewers_enabled;
                            const label = a ? (a.quota ? `配额 ${a.quota}` : '不限') + (a.hidden_libraries.length ? ` · 隐 ${a.hidden_libraries.length}` : '') : '未授权';
                            return html`<button type="button" class="vw-cell ${a ? 'has' : ''} ${off ? 'off' : ''}" data-action="cell" data-id="${v.id}" data-prefix="${n.prefix}" ${off && !a ? 'disabled' : ''}>
                                <span class="vw-c-node">${n.remark || n.prefix}</span><span class="vw-c-val">${off ? '已关闭' : label}</span></button>`;
                        })}</div>
                    </div>`)}</div>` : ''}
            </section>
            <section class="sec">
                <div class="sec-head"><h2>节点设置</h2><p>关闭开关的节点完全不走观看账号网关，客户端直连上游账号。所有观看账号的配额之和不能超过节点并发上限。</p></div>
                ${data.nodes.length ? html`
                <div class="tbl-wrap"><table class="tbl vw-nodes">
                    <thead><tr><th>节点</th><th>观看账号</th><th>节点并发上限</th><th class="r">已分配</th></tr></thead>
                    <tbody>${data.nodes.map(n => {
                        const u = used[n.prefix] || 0;
                        return html`<tr>
                            <td>${nodeName(n)}</td>
                            <td><label class="vw-hit"><input type="checkbox" class="switch" data-change="nodeEnabled" data-prefix="${n.prefix}" ${n.viewers_enabled ? 'checked' : ''} aria-label="在 ${n.remark || n.prefix} 开启观看账号"></label></td>
                            <td><input type="number" class="num vw-cap" min="0" value="${n.max_concurrent | 0}" data-change="nodeCap" data-prefix="${n.prefix}" aria-label="${n.remark || n.prefix} 并发上限"> <span class="faint">0 不限</span></td>
                            <td class="r num ${isFull(n, used) ? 'st warn' : ''}">${u}${n.max_concurrent ? '/' + n.max_concurrent : ''}</td>
                        </tr>`;
                    })}</tbody>
                </table></div>` : html`<p class="muted">还没有节点。</p>`}
            </section>`);
    }

    const viewer = id => data.viewers.find(v => v.id === id);
    async function call(path, opts, done) {
        try { const res = await api(path, opts); if (done) toast(done); return res || true; }
        catch (err) { toastError(err); return false; }
        finally { await load(); }
    }

    function openCell(btn) {
        const v = viewer(btn.dataset.id), n = data.nodes.find(x => x.prefix === btn.dataset.prefix);
        if (!v || !n) return;
        const a = v.access.find(x => x.prefix === n.prefix), cap = n.max_concurrent || 0;
        const room = quotaRoom(n, usedByNode(data.viewers), a?.quota || 0);
        const hidden = a?.hidden_libraries || [];
        const d = openPanel({
            title: (a ? '' : '授权 ') + v.username, sub: `${n.remark || n.prefix} /${n.prefix}`,
            content: html`
                <form class="sec" data-submit="saveAccess">
                    <label class="field"><span>并发配额</span>
                        <input name="quota" class="num" type="number" inputmode="numeric" min="${cap ? 1 : 0}" ${cap ? html`max="${room}"` : ''} value="${a ? a.quota || '' : 1}" placeholder="不限">
                        <span class="field-hint">${cap ? `节点上限 ${cap}，这个账号最多可设 ${room}。` : '节点不限并发。留空表示这个账号也不限。'}</span>
                    </label>
                </form>
                <div class="sec"><div class="sec-head"><h2>首页隐藏的媒体库</h2><p>勾选的媒体库不在首页显示。搜索和继续观看不受影响。</p></div>
                    <div class="vw-libs" role="group" aria-label="首页隐藏的媒体库"><span class="faint">读取媒体库…</span></div></div>
                <div class="sec sec-actions">
                    <button type="button" class="btn pri" data-action="saveAccess">${a ? '保存' : '授权'}</button>
                    ${a ? html`<button type="button" class="btn danger" data-action="revoke">移除访问</button>` : ''}
                </div>`,
        });
        const box = d.querySelector('.vw-libs');
        (async () => {
            try {
                if (!libs.has(n.prefix)) libs.set(n.prefix, (await api('/api/viewers/libraries?prefix=' + encodeURIComponent(n.prefix))).libraries);
                const list = libs.get(n.prefix);
                render(box, list.length ? list.map(l => html`<label class="vw-lib"><input type="checkbox" value="${l.id}" ${hidden.includes(l.id) ? 'checked' : ''}>${l.name}</label>`) : html`<span class="faint">该节点没有媒体库</span>`);
            } catch (err) { render(box, html`<span class="field-err">读取失败：${err.message}</span>`); }
        })();

        async function save() {
            const q = d.querySelector('[name="quota"]');
            if (!q.reportValidity()) return;
            const ids = box.querySelector('input') ? [...box.querySelectorAll('input:checked')].map(c => c.value) : hidden;
            if (await call('/api/viewers/access', { method: 'POST', body: { viewer_id: v.id, prefix: n.prefix, quota: q.value === '' ? 0 : Number(q.value), hidden_libraries: ids } }, a ? '已保存' : '已授权')) d.close();
        }
        on(d, {
            saveAccess: save,
            revoke: async () => {
                if (await confirm({ title: `移除 ${v.username} 在 /${n.prefix} 的访问？`, ok: '移除', danger: true })
                    && await call(`/api/viewers/access?viewer_id=${encodeURIComponent(v.id)}&prefix=${encodeURIComponent(n.prefix)}`, { method: 'DELETE' }, '已移除')) d.close();
            },
        });
        on(d, { saveAccess: (f, e) => { e.preventDefault(); save(); } }, 'submit');
    }

    function changePassword(btn) {
        const v = viewer(btn.dataset.id);
        if (!v) return;
        const d = openModal(html`
            <form><h2>修改 ${v.username} 的密码</h2>
                <label class="field"><span>新密码</span><input name="password" type="password" minlength="6" required autocomplete="new-password" placeholder="至少 6 位" autofocus></label>
                <p class="field-err" hidden></p><p class="muted">改密码后，该账号所有设备都会被登出。</p>
                <div class="modal-actions"><button type="button" class="btn" data-close>取消</button><button class="btn pri">修改密码</button></div>
            </form>`);
        const f = d.querySelector('form'), errEl = d.querySelector('.field-err');
        f.noValidate = true;
        f.onsubmit = async e => {
            e.preventDefault();
            const pw = f.password.value;
            if (pw.length < 6) { errEl.textContent = '密码至少 6 位'; errEl.hidden = false; f.password.setAttribute('aria-invalid', 'true'); f.password.focus(); return; }
            if (await call('/api/viewers', { method: 'POST', body: { id: v.id, password: pw } }, '密码已修改')) d.close();
        };
    }

    on(root, {
        reload: load,
        toggleCreate: () => { createOpen = root.querySelector('#vwCreate').hidden; draw(); if (createOpen) root.querySelector('#vwCreate input').focus(); },
        cell: openCell,
        password: changePassword,
        remove: async btn => {
            const v = viewer(btn.dataset.id);
            if (v && await confirm({ title: `删除账号 ${v.username}？`, body: '会删除该账号及其全部观看记录，不可恢复。', ok: '删除', danger: true }))
                call('/api/viewers?id=' + encodeURIComponent(v.id), { method: 'DELETE' }, '已删除');
        },
    });
    on(root, {
        toggleViewer: el => { el.disabled = true; call('/api/viewers', { method: 'POST', body: { id: el.dataset.id, enabled: el.checked } }); },
        nodeEnabled: el => { el.disabled = true; call('/api/viewers/node', { method: 'POST', body: { prefix: el.dataset.prefix, viewers_enabled: el.checked } }, '已保存'); },
        nodeCap: el => call('/api/viewers/node', { method: 'POST', body: { prefix: el.dataset.prefix, max_concurrent: Number(el.value) } }, '已保存'),
    }, 'change');
    on(root, {
        create: async (f, e) => {
            e.preventDefault();
            try { await api('/api/viewers', { method: 'POST', body: { username: f.username.value.trim(), password: f.password.value } }); }
            catch (err) { toastError(err); return; }
            toast('已创建'); createOpen = false; load();
        },
    }, 'submit');
    load();
}
