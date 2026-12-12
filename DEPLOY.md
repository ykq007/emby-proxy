# Deploy(Owner Runbook)

> 公共的一键部署（"Deploy to Cloudflare" 按钮）说明见 [README.md](README.md) / [README.en.md](README.en.md)。
> 本文件是仓库所有者（owner）自己的运维手册，不含任何密钥。

Owner 的生产 Worker: `emby`(D1: `emby-proxy-prod-db`)

## 配置拆分

- `wrangler.prod.toml`(gitignored,不进仓库)——owner 的真实配置:worker 名 `emby`、真实
  `database_id`、真实 `bucket_name`。`npm run deploy:prod` 用这份配置。
- `wrangler.toml`(已提交,公开)——按钮/公共配置:worker 名 `emby-proxy`,故意省略
  `database_id` / `bucket_name`。Cloudflare "Deploy to Cloudflare" 按钮部署时会读取这份文件,
  为每位部署者自动新建一个全新的 D1 数据库 / R2 存储桶,再写回真实 ID。
  文件里的 `[build] command`(build + obfuscate)是按钮部署能跑通的关键:dist/ 与 public/
  都不入库,Workers Builds 里 wrangler 靠这条命令在部署前现场构建出入口文件和静态资源。

**Owner 千万不要跑裸的 `npm run deploy`**——那会用公共 `wrangler.toml`(没有 owner 的真实
`database_id`/`bucket_name`),在 owner 自己的 Cloudflare 账号上新建一套全新资源,而不是部署到
现有生产环境。Owner 部署生产永远用 `npm run deploy:prod`。

## 一次性准备

```bash
npm install
wrangler login
```

环境变量(`ADMIN_TOKEN` / `CF_*`)在 Cloudflare Dashboard 已设为 plain_text bindings。
`wrangler.prod.toml` 里写了 `keep_vars = true`,deploy 不会覆盖。
**Secret 改用 `wrangler secret put <name> -c wrangler.prod.toml` 而不是 `[vars]` 写入仓库**。

## 部署生产(默认混淆)

```bash
npm run deploy:prod
```

= `build` + `obfuscate`(worker.js → dist/worker.obf.js)+ `wrangler deploy --no-bundle -c wrangler.prod.toml`

混淆配置与 <https://hx.crush.ccwu.cc/> 一致(参见 `scripts/obfuscate.js`)。

> 对比:裸 `npm run deploy`(不带 `:prod`)是公共/按钮路径,用的是提交到仓库的
> `wrangler.toml`,会在 owner 账号上自动新建资源——owner 日常操作不要用它。

## 紧急回退到非混淆版

```bash
npm run deploy:plain
```

(如需针对生产环境回退,补上 `-c wrangler.prod.toml`。)

## 后台任务调度

Worker 不再配置 Cloudflare cron。需要定时任务时,用外部 cron-job.org / GitHub Actions
打这两个端点(需 `Cookie: admin_token=<ADMIN_TOKEN>` + `?key=<ADMIN_TOKEN>`):

- `GET /api/_probe_now`   每 1 分钟
- `GET /api/_counts_now`  每天一次(UTC 00:05 推荐)

调度器应保管管理员密钥，不在调用日志中保存含密钥的 URL 或 Cookie。避免重叠执行；没有跨实例锁。没有外部调用时，Worker 不自行探测，也不发送 Telegram 提醒。播放保活记录与 HTTP 探测是两件事：探测不会代替用户播放。

- 心跳按最旧有效结果优先，处理最多 12 个已启用、无样本或满 4 分钟的节点。每次最多 6 路并发、48 次探测请求（含备用路径和失败重试）；这些是应用自己的预算，不是平台配额。首轮耗时较长时不重试。返回 `more: true` 表示仍有到期节点，交给下一次心跳处理。
- `ok: true` 表示本轮已处理，或 `skipped` 为 `empty` / `fresh`，不代表所有节点在线。检查 `checked`、`failed`、`retried` 与 `hops`。HTTP 可达不等于能登录或播放。写入或汇总失败返回 500，不当成节点离线。
- 面板只读取最近 60 分钟的探测样本。样本满 10 分钟标为过期，窗口内无样本则待探测。每小时由下一次心跳补汇总已结束的小时，再清理原始记录（留 24 小时）及小时汇总（留 30 天）。可用率按已记录样本计算；未探测的时段不会补成成功或失败。已有部署不能恢复之前清理掉的历史。
- 面板每次读取最多轮换 6 个缺少计数或计数满 60 秒的节点，后台更新不保证每次完成。每日外部 `_counts_now` 仍是兜底，`routes` 为纳入的节点数，`updated` 为已写入的节点数；没有凭据或库未变化时可以跳过。
