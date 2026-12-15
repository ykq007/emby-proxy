import { html, render } from './html.js';
import { api, busy, confirm, toast, toastError } from './ui.js';

export function isNewer(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x > y;
    }
    return false;
}

async function check() {
    const RAW_URL = typeof __GITHUB_RAW_URL__ === 'string' ? __GITHUB_RAW_URL__ : '';
    if (!/^https?:\/\//.test(RAW_URL)) return;
    let code;
    try {
        const res = await fetch(RAW_URL + '?t=' + Date.now());
        if (!res.ok) return;
        code = await res.text();
    } catch { return; }
    const latest = code.match(/\/\/\s*VERSION:\s*v?([\d.]+)/i)?.[1];
    if (!latest || !isNewer(latest, __CURRENT_VERSION__)) return;

    const bar = document.createElement('div');
    bar.className = 'note update-note';
    bar.setAttribute('role', 'status');
    render(bar, html`
        <span>发现新版本 <b class="num">v${latest}</b>，当前 <span class="num">v${__CURRENT_VERSION__}</span>。</span>
        <button type="button" class="btn pri sm" data-upgrade>一键升级</button>
        <button type="button" class="icon-btn" data-dismiss aria-label="忽略">×</button>`);
    document.getElementById('page').before(bar);
    bar.querySelector('[data-dismiss]').onclick = () => bar.remove();
    const btn = bar.querySelector('[data-upgrade]');
    btn.onclick = async () => {
        if (!await confirm({ title: `升级到 v${latest}？`, body: '会从 GitHub 拉取最新版本并覆盖当前 Worker。环境变量和数据库绑定会保留。', ok: '升级', danger: true })) return;
        await busy(btn, '正在部署…', async () => {
            try {
                await api('/api/deploy', { method: 'POST', body: { newCode: code } });
                toast('在线更新完成，即将刷新页面');
                setTimeout(() => location.reload(), 1200);
            } catch (err) { toastError(new Error('更新失败：' + err.message)); }
        });
    };
}
if (typeof document !== 'undefined') check();
