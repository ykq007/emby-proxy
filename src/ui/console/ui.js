import { html, render } from './html.js';

export async function api(path, { method = 'GET', body, signal } = {}) {
    const res = await fetch(path, {
        method, signal, credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) { location.reload(); throw new Error('登录已失效'); }
    const text = await res.text();
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok || (data && typeof data === 'object' && data.success === false)) {
        const msg = data && typeof data === 'object' ? (data.msg || data.error || data.message) : data;
        throw new Error(msg || `HTTP ${res.status}`);
    }
    return data;
}

export function on(root, handlers, type = 'click') {
    const attr = type === 'click' ? 'action' : type;
    const listener = e => {
        const el = e.target.closest(`[data-${attr}]`);
        if (el && root.contains(el)) handlers[el.dataset[attr]]?.(el, e);
    };
    root.addEventListener(type, listener);
    return () => root.removeEventListener(type, listener);
}

export async function busy(btn, label, fn) {
    const prev = btn.textContent;
    btn.disabled = true;
    if (label) btn.textContent = label;
    try { return await fn(); }
    finally { btn.disabled = false; if (label) btn.textContent = prev; }
}

export function toast(msg, kind = 'ok') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    el.textContent = msg;
    if (kind === 'err') {
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'toast-x'; x.setAttribute('aria-label', '关闭'); x.textContent = '×';
        x.onclick = () => el.remove();
        el.append(x);
    }
    document.getElementById('toasts').append(el);
    setTimeout(() => el.remove(), kind === 'err' ? 8000 : 3000);
}

export const toastError = err => toast(err?.message || String(err), 'err');

function dialog(className, content) {
    const d = document.createElement('dialog');
    d.className = className;
    render(d, content);
    const heading = d.querySelector('h2');
    if (heading) {
        heading.id ||= 'dialog-title-' + document.querySelectorAll('dialog').length;
        d.setAttribute('aria-labelledby', heading.id);
    } else {
        d.setAttribute('aria-label', d.querySelector('nav')?.getAttribute('aria-label') || '操作选项');
    }
    d.addEventListener('close', () => d.remove());
    d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
    document.body.append(d);
    d.showModal();
    return d;
}

export const openModal = (content, className = '') => dialog(('modal ' + className).trim(), content);

export function confirm({ title, body = '', ok = '确定', danger = false }) {
    return new Promise(resolve => {
        const d = dialog('modal', html`
            <form method="dialog">
                <h2>${title}</h2>
                ${body ? html`<p class="muted">${body}</p>` : ''}
                <div class="modal-actions">
                    <button class="btn" value="no" ${danger ? 'autofocus' : ''}>取消</button>
                    <button class="btn ${danger ? 'danger' : 'pri'}" value="yes" ${danger ? '' : 'autofocus'}>${ok}</button>
                </div>
            </form>`);
        d.addEventListener('close', () => resolve(d.returnValue === 'yes'));
    });
}

export function openPanel({ title, sub = '', content = '' }) {
    const d = dialog('panel', html`
        <header class="panel-head">
            <button type="button" class="icon-btn panel-back" data-close aria-label="返回">‹</button>
            <div class="panel-title"><h2>${title}</h2>${sub ? html`<div class="muted num">${sub}</div>` : ''}</div>
            <button type="button" class="icon-btn panel-x" data-close aria-label="关闭">×</button>
        </header>
        <div class="panel-body"></div>`);
    d.body = d.querySelector('.panel-body');
    render(d.body, content);
    return d;
}

export function openSheet(content) {
    const d = dialog('sheet', content);
    d.addEventListener('click', e => { if (e.target.closest('a')) d.close(); });
    return d;
}

export function setStatusLine(text, level = 'ok') {
    const el = document.getElementById('statusLine');
    if (!el) return;
    el.hidden = !text;
    el.className = 'status-line st ' + level;
    const label = el.querySelector('span');
    if (label.textContent !== text) label.textContent = text;
    el.title = text;
}
