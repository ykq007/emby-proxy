// Console HTML shell. Server-side template: it interpolates the hashed asset paths and the version.
// The sidebar and phone tab bar render here from NAV; src/ui/console/main.js mounts the pages.
import { CSS_HREF, APP_JS_SRC } from './asset-manifest.js';
import { CURRENT_VERSION } from '../util/version.js';
import { NAV } from './console/nav.js';
import { FAVICON, THEME_BOOT } from './head.js';

// Monochrome line symbols support, never replace, the navigation labels.
const symbols = {
    overview: 'M3 12h4l3-8 4 16 3-8h4',
    stats: 'M4 4v16h17M9 15v-3m5 3V5m5 10V9',
    speed: 'M4 17a9 9 0 1 1 16 0H4Zm8-3 4-6',
    cdn: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z',
    redirect: 'M5 6v10a3 3 0 0 0 3 3h5M5 14l9-9h5m-5 5 5-5-5-3',
    nodes: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h1M7 17h1',
    global: 'M3 7h4m5 0h9M3 17h10m5 0h3M7 5h5v4H7zM13 15h5v4h-5z',
    viewers: 'M3 20v-1a6 6 0 0 1 12 0v1M5 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0ZM16 4a3 3 0 0 1 0 6m1 3a6 6 0 0 1 4 6v1',
    tools: 'M3 8h18v12H3zM8 8V4h8v4M3 13h18M10 13v2h4v-2',
    danger: 'M12 3 2 20h20L12 3Zm0 6v4m0 3v.2',
    more: 'M4 5h16M4 12h16M4 19h16',
};
const icon = key => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${symbols[key]}"/></svg>`;

const sidebar = NAV.map(g => `
            <div class="nav-group">${g.group}</div>${g.pages.map(p => `
            <a href="#${p.key}" data-nav="${p.key}"${p.danger ? ' class="danger"' : ''}>${icon(p.key)}${p.label}</a>`).join('')}`).join('');

const tabbar = NAV.flatMap(g => g.pages).filter(p => p.phone).map(p => `
        <a href="#${p.key}" data-nav="${p.key}">${icon(p.key)}${p.phone}</a>`).join('');

export const HTML_UI = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
    <title>Emby Proxy</title>
    ${THEME_BOOT}
    ${FAVICON}
    <link rel="stylesheet" href="${CSS_HREF}">
    <script defer src="https://cdn.jsdelivr.net/npm/sortablejs@1.15.6/Sortable.min.js" integrity="sha384-HZZ/fukV+9G8gwTNjN7zQDG0Sp7MsZy5DDN6VfY3Be7V9dvQpEpR2jF2HlyFUUjU" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
    <script defer src="${APP_JS_SRC}"></script>
</head>
<body>
    <a class="skip" href="#page" data-action="skip">跳到内容</a>
    <div class="shell">
        <aside class="side">
            <div class="brand"><i aria-hidden="true"></i>Emby Proxy</div>
            <nav aria-label="主导航">${sidebar}
            </nav>
            <div class="side-foot num">v${CURRENT_VERSION}</div>
        </aside>
        <div class="main">
            <header class="top">
                <div class="crumb"><span id="crumbGroup"></span><span class="crumb-sep"> / </span><h1 id="crumbPage"></h1></div>
                <a class="status-line st" id="statusLine" href="#overview" hidden><i aria-hidden="true"></i><span></span></a>
                <span class="grow"></span>
                <button type="button" class="kbd-btn" data-action="palette" aria-label="打开命令面板 ⌘K" aria-keyshortcuts="Meta+K Control+K">⌘K</button>
                <button type="button" class="icon-btn" data-action="theme" aria-label="切换主题">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/></svg>
                </button>
                <button type="button" class="icon-btn" data-action="logout" aria-label="退出登录">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/></svg>
                </button>
            </header>
            <main id="page" tabindex="-1" aria-labelledby="crumbPage"></main>
        </div>
    </div>
    <nav class="tabbar" aria-label="底部导航">${tabbar}
        <button type="button" data-action="more" data-nav="more">${icon('more')}更多</button>
    </nav>
    <div id="toasts" class="toasts"></div>
</body>
</html>
`;

// Weak ETag from the version and length, for 304s on /.
export const HTML_UI_ETAG = `W/"${CURRENT_VERSION}-${HTML_UI.length.toString(36)}"`;
