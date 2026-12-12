[中文](README.md) | **English**

# Emby Proxy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ykq007/emby-proxy)

A self-hosted, multi-node Emby reverse-proxy console that runs entirely on Cloudflare Workers.

## Screenshots

| Monitoring dashboard | Authentication |
| :---: | :---: |
| ![Dashboard](docs/screenshots/dashboard.png) | ![Login](docs/screenshots/login.png) |

## Features

- **Multi-node reverse proxy** — route requests to one or more upstream Emby servers, with node/route management from a web console.
- **DNS & optimized-domain management** — manage DNS records and CDN "optimized" (CF-friendly) domains for your Emby routes directly from the panel.
- **Node probing** — health probes for every node, driven by external calls to `/api/_probe_now` (see "Scheduled work" below).
- **Traffic & media stats** — bandwidth/traffic accounting and media (movie/show) count tracking per route.
- **Responsive web console** — a single admin panel (protected by `ADMIN_TOKEN`) for managing everything above.

## One-click deploy

1. Click **Deploy to Cloudflare** above.
2. Cloudflare forks this repo into your own GitHub account and connects it to Workers Builds.
3. Cloudflare auto-provisions a fresh **D1 database** and **R2 bucket** for your deployment (no manual resource setup).
4. You'll be prompted for environment variables — set at minimum `ADMIN_TOKEN` (required). CF_* variables are optional and can be left blank.
5. Cloudflare builds (including obfuscation) and deploys the Worker automatically.

There is **no manual SQL or migration step** — the D1 schema self-migrates on first request (`ensureSchema()`).

## After deploy

1. Open your `*.workers.dev` URL.
2. Log in with the `ADMIN_TOKEN` you set during the guided deploy.
3. You can set or rotate `ADMIN_TOKEN` later from the Cloudflare dashboard (**Workers & Pages → your worker → Settings → Variables and Secrets**), or via:

```bash
wrangler secret put ADMIN_TOKEN
```

## Configuration reference

| Variable | Required | Enables | How to get it |
|---|---|---|---|
| `ADMIN_TOKEN` | **Yes** | Protects the panel and admin APIs, not public status or share pages. Without it the worker refuses all admin requests. | Pick a long, random string yourself. |
| `CF_API_TOKEN` | No | DNS management, Worker placement/deploy settings, and traffic/analytics stats pulled from the Cloudflare API. | Create a Cloudflare API token with **Zone: DNS (Edit)**, **Account: Workers Scripts (Edit)**, and **Zone: Analytics (Read)** scopes. |
| `CF_ACCOUNT_ID` | No | Required alongside `CF_API_TOKEN` for account-scoped calls (Worker placement, etc.). | Cloudflare dashboard → right sidebar of any zone/account overview page. |
| `CF_ZONE_ID` | No | Required alongside `CF_API_TOKEN` for DNS record management on your domain. | Cloudflare dashboard → your domain's overview page. |
| `CF_DOMAIN` | No | The base domain used when creating/managing DNS records and optimized domains. | Your own domain, already added as a Cloudflare zone. |
| `CF_WORKER_NAME` | No | Needed for Worker placement/deploy-region management via the CF API. | The Worker's script name (as shown in the dashboard). |

Any `CF_*` variable left blank simply disables the corresponding feature — the rest of the app works normally.

## Enabling advanced features later

You don't need CF_* at deploy time. Add them whenever you're ready:

- **Dashboard**: Workers & Pages → your worker → Settings → Variables and Secrets → add the variable(s) → redeploy is not required for most vars to take effect on next request.
- **CLI**:

```bash
wrangler secret put CF_API_TOKEN
wrangler secret put CF_ACCOUNT_ID
wrangler secret put CF_ZONE_ID
wrangler secret put CF_DOMAIN
wrangler secret put CF_WORKER_NAME
```

## Viewer accounts

Give friends their own login on a node without sharing the node's Emby password (**Config → Viewer accounts**):

- **Per-node switch, off by default.** A node that is switched off proxies exactly as before and skips all viewer code. Switching it on first checks that the proxy can log in upstream with the node's Emby account.
- A viewer logs in from a native Emby app (not a browser) at `https://<worker>/<alias>` with the username and password you created. The proxy signs in to upstream as the node's Emby account (the Emby username/password set on the node), so that field is required.
- **Own watch state.** Played marks, resume positions, favorites, Continue Watching and Next Up are kept per viewer in D1. Writes go to upstream first and are saved locally only if upstream succeeds.
- **Concurrent streams.** Each node has a cap, and each viewer gets a quota on each node. Quotas on a node can't add up to more than its cap (0 means unlimited). Going over returns 429. A slot is freed on stop, or after 3 minutes without a playback heartbeat.
- **Library hiding.** Hide chosen libraries from a viewer's home screen. Search and Continue Watching are not affected.
- **Viewer tokens.** Viewer tokens (`ev_…`) never reach upstream, and the upstream token never reaches the viewer. Anyone using their own upstream Emby account is unaffected.
- **Limitations.**
  - The `IsUnplayed` filter and series unplayed counts still come from the shared upstream account.
  - Use a **non-admin** upstream account. Viewers are blocked from deleting items and editing users, but the account's other rights still apply.

## Playback and retries

- The proxy streams uploads once. Only bodyless `GET` and `HEAD` requests can retry across addresses. If a write times out, check the result before trying again. Separately, a viewer session can sign in again and retry once after an upstream `401`.
- The proxy preserves range and conditional headers when forwarding to a node. Relative redirects such as `../part.ts` resolve against the address that answered.

## Architecture

- **Cloudflare Worker** — the whole app (routing, proxying, admin API) runs as a single Worker (`src/index.js`).
- **D1 (binding `DB`)** — persistent state: routes/nodes, DNS records, probe history, media counts, and auth rate-limiting. Schema self-migrates at runtime.
- **R2 (binding `POSTER_CACHE`)** — stores complete public images up to 5 MiB each. Only cookie-free `GET` requests with no parameters or standard image and version parameters qualify. Emby credentials, custom node headers or any explicit origin cache policy (including `private`) prevent new R2 writes. Existing objects are not purged.
- **Static assets (`public/`)** — the panel's CSS/JS are served directly from Cloudflare's edge via `[assets]`, bypassing the Worker on a cache hit.

## Scheduled work

This Worker has no Cloudflare cron triggers. To probe nodes or refresh media counts on a schedule, call these endpoints from an external service (GitHub Actions, an uptime service, or your own cron box):

```bash
# About once a minute: probe only nodes due for a check
curl "https://<your-worker>.workers.dev/api/_probe_now?key=<ADMIN_TOKEN>" \
  -H "Cookie: admin_token=<ADMIN_TOKEN>"

# once a day — refresh media (movie/show) counts
curl "https://<your-worker>.workers.dev/api/_counts_now?key=<ADMIN_TOKEN>" \
  -H "Cookie: admin_token=<ADMIN_TOKEN>"
```

Keep the scheduler URLs and cookies out of logs. A successful probe call does not mean every node is online. See [DEPLOY.md](DEPLOY.md) for probe timing.

The keepalive countdown uses observed playback-related requests, including prechecks. It does not prove playback or send Telegram reminders.

## Local development

```bash
npm install
wrangler login
cp .dev.vars.example .dev.vars   # fill in ADMIN_TOKEN
npm run build
wrangler dev
```

Run the test suite and other checks with:

```bash
npm test          # unit tests
npm run verify    # build + lint + UI snapshot check + tests
```

## Self-hosted / owner deploy (with obfuscation)

If you're deploying from your own machine instead of the one-click flow:

```bash
npm run deploy         # uses the public wrangler.toml
npm run deploy:prod    # uses your own wrangler.prod.toml
```

Both commands build the Worker and obfuscate the shipped JavaScript (`dist/worker.obf.js`) before running `wrangler deploy --no-bundle`. The obfuscation only affects the deployed artifact — the source in this repository stays fully readable.

## Security notes

- Choose a long, random `ADMIN_TOKEN`. Browser writes to admin APIs must come from the same origin. The proxy removes the console cookie before forwarding to a node.
- Country rules prefer Cloudflare's `request.cf.country` and fall back to `CF-IPCountry` only when that metadata is absent.
- Failed-auth attempts are rate-limited per IP (D1-backed fixed window), with a fail2ban-style automatic ban for sustained abuse.
- Obfuscation hardens the deployed Worker artifact only; it is not a substitute for a strong `ADMIN_TOKEN`.

## License

MIT
