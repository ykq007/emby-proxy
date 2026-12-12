**中文** | [English](README.en.md)

# Emby Proxy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ykq007/emby-proxy)

一个完全运行在 Cloudflare Workers 上的自托管 **Emby 多节点反向代理控制台**。

## 界面预览

| 监控看板 | 身份验证 |
| :---: | :---: |
| ![监控看板](docs/screenshots/dashboard.png) | ![登录页](docs/screenshots/login.png) |

## 功能概览

- **多节点反向代理**：通过统一入口转发到一个或多个上游 Emby 服务器，并在 Web 控制台中管理节点与路由。
- **DNS 与优选域名管理**：从面板直接管理 DNS 记录，以及适合 Cloudflare/CDN 使用的 Emby 路由优选域名。
- **节点探针**：探测每个节点的健康状态；可由外部定时调用 `/api/_probe_now` 驱动（见下文「定时任务」）。
- **流量与媒体统计**：按路由统计带宽/流量，并跟踪媒体库电影、剧集等数量。
- **响应式 Web 控制台**：使用 `ADMIN_TOKEN` 保护的单一管理面板，用于操作以上所有功能。

## 一键部署

1. 点击上方 **Deploy to Cloudflare** 按钮。
2. Cloudflare 会将本仓库 fork 到你的 GitHub 账号，并连接到 Workers Builds。
3. Cloudflare 会自动为本次部署创建新的 **D1 数据库** 和 **R2 存储桶**，无需手动准备资源。
4. 部署向导会提示你填写环境变量：至少设置 `ADMIN_TOKEN`（必填）。`CF_*` 变量都是可选项，可以留空。
5. Cloudflare 会自动构建（含代码混淆）并部署 Worker。

不需要手动执行 SQL 或迁移命令。D1 schema 会在首次请求时通过 `ensureSchema()` 自动迁移。

## 部署完成后

1. 打开你的 `*.workers.dev` 地址。
2. 使用部署时设置的 `ADMIN_TOKEN` 登录。
3. 之后如需设置或轮换 `ADMIN_TOKEN`，可以在 Cloudflare Dashboard 中进入 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets** 修改，或通过命令行执行：

```bash
wrangler secret put ADMIN_TOKEN
```

## 配置参考

| 变量 | 是否必填 | 启用能力 | 如何获取 |
|---|---|---|---|
| `ADMIN_TOKEN` | **是** | 保护管理面板和管理 API，不包括公开状态页和分享页。未配置时 Worker 会拒绝所有管理请求。 | 自行生成一串足够长的随机字符串。 |
| `CF_API_TOKEN` | 否 | DNS 管理、Worker placement/部署设置，以及从 Cloudflare API 拉取流量/分析统计。 | 创建具备 **Zone: DNS (Edit)**、**Account: Workers Scripts (Edit)**、**Zone: Analytics (Read)** 权限的 Cloudflare API Token。 |
| `CF_ACCOUNT_ID` | 否 | 配合 `CF_API_TOKEN` 调用账号级接口，例如 Worker placement。 | Cloudflare Dashboard 的账号或 zone overview 页面右侧栏。 |
| `CF_ZONE_ID` | 否 | 配合 `CF_API_TOKEN` 管理指定域名的 DNS 记录。 | Cloudflare Dashboard 对应域名的 overview 页面。 |
| `CF_DOMAIN` | 否 | 创建和管理 DNS 记录、优选域名时使用的根域名。 | 已添加到 Cloudflare 的自有域名。 |
| `CF_WORKER_NAME` | 否 | 通过 Cloudflare API 管理 Worker placement/部署区域时需要。 | Cloudflare Dashboard 中显示的 Worker 脚本名称。 |

留空的 `CF_*` 变量只会禁用对应功能，其余功能仍可正常使用。

## 后续启用高级功能

部署时不必填写 `CF_*`。需要时随时补充即可：

- **Dashboard**：Workers & Pages → 你的 Worker → Settings → Variables and Secrets → 添加变量。多数变量会在下一次请求时生效，无需重新部署。
- **CLI**：

```bash
wrangler secret put CF_API_TOKEN
wrangler secret put CF_ACCOUNT_ID
wrangler secret put CF_ZONE_ID
wrangler secret put CF_DOMAIN
wrangler secret put CF_WORKER_NAME
```

## 观看账号（Viewers）

给朋友开独立登录，无需共享节点的 Emby 密码（**配置 → 观看账号**）：

- **每节点开关，默认关闭**：关闭的节点照常直通上游，完全不经过 viewer 逻辑。开启时会先用节点的 Emby 账号实际登录一次上游校验。
- 使用原生 Emby 客户端（不支持浏览器）连接 `https://<worker>/<前缀>`，用你创建的用户名/密码登录。代理以节点的上游 Emby 账号登录上游（节点里的 Emby 用户名/密码，必填）。
- **独立观看状态**：已播放、续播进度、收藏、继续观看、下一集按 viewer 保存在 D1。写操作先写上游，成功后再写本地。
- **并发配额**：每个节点有并发上限，每个 viewer 在每个节点有配额，配额之和不能超过上限（0 = 不限）。超限返回 429。停止播放、或 3 分钟无心跳时释放。
- **隐藏首页媒体库**：可按 viewer 隐藏指定媒体库，搜索和继续观看不受影响。
- **令牌隔离**：viewer 令牌（`ev_…`）不会发往上游，上游令牌也不会返回给 viewer。直接使用上游 Emby 账号的用户不受影响。
- **已知限制**：
  - `IsUnplayed` 过滤和剧集未播数量仍来自共享的上游账号。
  - 请给节点配置**非管理员**上游账号。viewer 已被禁止删除媒体和修改用户，但该账号的其他权限仍然有效。

## 播放与重试

- 上传内容只转发一次。代理只对不带请求体的 `GET` 和 `HEAD` 请求尝试其他地址。写入超时后，请先核对结果再重试。观看账号的登录续期另算：上游返回 `401` 时，可重新登录并重试一次。
- 代理向节点转发时保留范围和条件请求头。`../part.ts` 这类相对跳转按实际响应的节点地址解析。

## 架构

- **Cloudflare Worker**：整个应用以单个 Worker (`src/index.js`) 运行，负责路由、反向代理与管理 API。
- **D1（绑定名 `DB`）**：持久化节点/路由、DNS 记录、探针历史、媒体计数、鉴权限流等状态，schema 在运行时自动迁移。
- **R2（绑定名 `POSTER_CACHE`）**：仅缓存不超过 5 MiB 的完整公开图片。`GET` 请求不能带 Cookie，查询参数仅限常见的图片或版本参数。请求带有 Emby 凭证或节点自定义请求头，或源站已指定缓存策略（包括 `private`）时，不写入 R2。已有对象不会被清除。
- **静态资源（`public/`）**：面板 CSS/JS 通过 `[assets]` 直接由 Cloudflare 边缘返回，命中缓存时不进入 Worker 逻辑。

## 定时任务

本 Worker 不配置 Cloudflare cron 触发器。如需定期探测节点或刷新媒体计数，可用外部服务（GitHub Actions、监控服务或自己的 cron 主机）调用以下端点：

```bash
# 约每分钟调用一次：只探测已到检查时间的节点
curl "https://<your-worker>.workers.dev/api/_probe_now?key=<ADMIN_TOKEN>" \
  -H "Cookie: admin_token=<ADMIN_TOKEN>"

# 每天调用一次：刷新媒体库电影/剧集等计数
curl "https://<your-worker>.workers.dev/api/_counts_now?key=<ADMIN_TOKEN>" \
  -H "Cookie: admin_token=<ADMIN_TOKEN>"
```

请勿在日志中记录定时任务的完整 URL 或 Cookie。探测接口调用成功不代表所有节点在线。探测周期见 [DEPLOY.md](DEPLOY.md)。

保号倒计时依据观察到的播放相关请求（包括播放前检查），不能证明用户实际播放，也不会发送 Telegram 提醒。

## 本地开发

```bash
npm install
wrangler login
cp .dev.vars.example .dev.vars   # 填写 ADMIN_TOKEN
npm run build
wrangler dev
```

运行测试和检查：

```bash
npm test          # 单元测试
npm run verify    # 构建 + lint + UI 快照检查 + 测试
```

## 自托管 / 所有者部署（含混淆）

如果你不走一键部署流程，而是从本机部署：

```bash
npm run deploy         # 使用公开的 wrangler.toml
npm run deploy:prod    # 使用你自己的 wrangler.prod.toml
```

两个命令都会先构建 Worker，并在 `wrangler deploy --no-bundle` 前混淆最终发布的 JavaScript (`dist/worker.obf.js`)。混淆只影响部署产物，仓库源码保持可读。

## 安全提示

- 为 `ADMIN_TOKEN` 使用足够长、足够随机的字符串。浏览器写入管理 API 时必须同源。代理转发到节点前会移除面板登录 Cookie。
- 国家限制优先使用 Cloudflare 的 `request.cf.country`，仅在缺少该元数据时才读取 `CF-IPCountry`。
- 鉴权失败会按 IP 做 D1 固定窗口限流，并对持续攻击触发 fail2ban 式自动封禁。
- 代码混淆只用于加固已部署的 Worker 产物，不能替代强 `ADMIN_TOKEN`。

## 许可证

MIT
