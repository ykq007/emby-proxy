import { html, render } from '../html.js';
import { api, confirm, on, toast, toastError } from '../ui.js';

const regions = (provider, list) => list.map(([code, label]) => ({ value: provider + ':' + code, label }));
export const REGIONS = {
    aws: regions('aws', [
        ['ap-east-1', '中国香港'], ['ap-northeast-1', '日本（东京）'], ['ap-northeast-3', '日本（大阪）'],
        ['ap-southeast-1', '新加坡'], ['ap-northeast-2', '韩国（首尔）'], ['us-west-1', '美国西部（加州）'],
        ['us-west-2', '美国西部（俄勒冈）'], ['us-east-1', '美国东部（弗吉尼亚）'], ['ap-southeast-2', '澳大利亚（悉尼）'],
        ['ap-south-1', '印度（孟买）'], ['eu-west-2', '英国（伦敦）'], ['eu-central-1', '德国（法兰克福）'],
    ]),
    gcp: regions('gcp', [
        ['asia-east1', '中国台湾（彰化）'], ['asia-east2', '中国香港'], ['asia-northeast1', '日本（东京）'],
        ['asia-northeast2', '日本（大阪）'], ['asia-northeast3', '韩国（首尔）'], ['asia-southeast1', '新加坡'],
        ['us-west2', '美国西部（洛杉矶）'], ['us-west1', '美国西部（俄勒冈）'], ['us-east4', '美国东部（弗吉尼亚）'],
        ['australia-southeast1', '澳大利亚（悉尼）'], ['europe-west2', '英国（伦敦）'], ['europe-west3', '德国（法兰克福）'],
    ]),
    azure: regions('azure', [
        ['eastasia', '中国香港（East Asia）'], ['southeastasia', '新加坡（Southeast Asia）'], ['japaneast', '日本东部（东京）'],
        ['japanwest', '日本西部（大阪）'], ['koreacentral', '韩国中部（首尔）'], ['westus', '美国西部（West US）'],
        ['eastus', '美国东部（East US）'], ['uksouth', '英国南部（伦敦）'], ['westeurope', '西欧（荷兰）'],
    ]),
};
export const MODES = [
    { value: 'smart', label: '智能调度（Smart Placement）' },
    { value: 'off', label: '边缘节点（默认，离访客近）' },
    { value: 'aws', label: 'AWS 机房' }, { value: 'gcp', label: 'GCP 机房' }, { value: 'azure', label: 'Azure 机房' },
    { value: 'custom', label: '手动输入区域代码' },
];
export function formFromPlacement(p) {
    if (!p?.region) return { mode: p?.mode === 'smart' ? 'smart' : 'off', region: '', custom: '' };
    const provider = p.region.split(':')[0];
    return REGIONS[provider]?.some(r => r.value === p.region)
        ? { mode: provider, region: p.region, custom: '' }
        : { mode: 'custom', region: '', custom: p.region };
}
export function placementBody({ mode, region, custom }) {
    if (REGIONS[mode]) return { placement: { region: region || REGIONS[mode][0].value } };
    if (mode === 'custom') {
        const code = custom.trim();
        return code ? { placement: { region: code } } : { error: '请填写区域代码，例如 gcp:asia-east2' };
    }
    return { placement: { mode: mode === 'smart' ? 'smart' : 'off' } };
}
export function placementLabel(form) {
    if (REGIONS[form.mode]) return REGIONS[form.mode].find(r => r.value === form.region)?.label || form.region;
    return form.mode === 'custom' ? form.custom : form.mode === 'smart' ? '智能调度' : '边缘节点';
}

export function mount(root) {
    render(root, html`
        <section class="sec">
            <div class="sec-head"><h2>配置备份</h2><p>导出全部节点为 JSON 文件，或从文件导入。</p></div>
            <div class="sec-actions">
                <button type="button" class="btn" data-action="exportConfig">导出当前配置</button>
                <button type="button" class="btn" data-action="pickImport">导入配置…</button>
                <input type="file" accept=".json,application/json" data-change="importFile" hidden>
            </div>
        </section>
        <section class="sec">
            <div class="sec-head"><h2>cURL 请求头解析</h2><p>解析器在节点编辑器里。打开一个节点，在自定义请求头处粘贴 cURL 命令。</p></div>
            <div class="sec-actions"><a class="btn" href="#nodes">去部署节点</a></div>
        </section>
        <form class="sec" data-submit="placement">
            <div class="sec-head"><h2>Worker 调度</h2><p>控制 Worker 实际落地的物理机房。由后台调度，不暴露任何私钥。</p></div>
            <div class="fields">
                <label class="field"><span>调度模式</span><select name="mode" data-change="placeMode">${MODES.map(m => html`<option value="${m.value}">${m.label}</option>`)}</select></label>
                <label class="field" data-show="region" hidden><span>落地区域</span><select name="region"></select></label>
                <label class="field" data-show="custom" hidden><span>区域代码</span><input name="custom" placeholder="例：gcp:us-west1" autocomplete="off"></label>
            </div>
            <div class="sec-actions">
                <button class="btn pri">提交修改</button>
                <span class="st off" id="placeStatus" role="status"><i aria-hidden="true"></i><span>正在读取当前设置…</span></span>
            </div>
        </form>`);

    const form = root.querySelector('[data-submit="placement"]');
    const status = (text, level) => { const el = root.querySelector('#placeStatus'); el.className = 'st ' + level; el.lastElementChild.textContent = text; };
    const showMode = (mode, region = '') => {
        form.mode.value = mode;
        form.querySelector('[data-show="region"]').hidden = !REGIONS[mode];
        form.querySelector('[data-show="custom"]').hidden = mode !== 'custom';
        if (REGIONS[mode]) {
            render(form.region, REGIONS[mode].map(r => html`<option value="${r.value}">${r.label}</option>`));
            if (region) form.region.value = region;
        }
    };
    const current = () => ({ mode: form.mode.value, region: form.region.value, custom: form.custom.value });

    async function loadPlacement() {
        try {
            const state = formFromPlacement((await api('/api/placement')).placement);
            showMode(state.mode, state.region);
            form.custom.value = state.custom;
            status('当前：' + placementLabel(state), 'ok');
        } catch (err) { status('无法读取当前设置：' + err.message, 'err'); }
    }
    async function submitPlacement(f, e) {
        e.preventDefault();
        const body = placementBody(current());
        if (body.error) { status(body.error, 'err'); form.custom.focus(); return; }
        status('正在提交…', 'warn');
        try {
            const res = await api('/api/placement', { method: 'POST', body });
            status((res.msg || '已修改') + ' 当前：' + placementLabel(current()), 'ok');
        } catch (err) { status(err.message, 'err'); }
    }
    async function exportConfig() {
        try {
            const routes = await api('/api/routes');
            const a = Object.assign(document.createElement('a'), {
                href: URL.createObjectURL(new Blob([JSON.stringify(routes, null, 2)], { type: 'application/json' })),
                download: 'emby_proxy_backup.json',
            });
            a.click();
            URL.revokeObjectURL(a.href);
            toast('配置已导出');
        } catch (err) { toastError(err); }
    }
    async function importFile(input) {
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        let routes;
        try { routes = JSON.parse(await file.text()); } catch { return toast('文件不是有效的 JSON', 'err'); }
        if (!Array.isArray(routes)) return toast('配置格式应为节点数组', 'err');
        if (!await confirm({ title: `导入 ${routes.length} 个节点？`, body: '同名路径的节点会被覆盖，其余保留。', ok: '导入' })) return;
        try {
            const res = await api('/api/routes/import', { method: 'POST', body: routes });
            toast(`已导入 ${res.imported} 个节点` + (res.skipped?.length ? `，跳过 ${res.skipped.length} 个` : ''));
            res.skipped?.forEach(s => toast(`跳过 ${s.prefix}：${s.reason}`, 'err'));
        } catch (err) { toastError(err); }
    }

    on(root, { exportConfig, pickImport: () => root.querySelector('[data-change="importFile"]').click() });
    on(root, { importFile, placeMode: el => showMode(el.value) }, 'change');
    on(root, { placement: submitPlacement }, 'submit');
    showMode('smart');
    loadPlacement();
}
