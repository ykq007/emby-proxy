import { ensureSchema } from './db/schema.js';
import { HTML_UI, HTML_UI_ETAG } from './ui/dashboard.js';
import { proxyRequest } from './proxy/engine.js';
import { requireAuth } from './middleware/auth.js';
import { handleCf } from './api/cf.js';
import { handleSystem, handlePublic } from './api/system.js';
import { handlePlacement } from './api/cf.js';
import { handleOptimizedDomains } from './api/optimized-domains.js';
import { handleDns } from './api/dns.js';
import { handleRoutes } from './api/routes.js';
import { handleStatusApi } from './api/status.js';
import { handleViewers } from './api/viewers.js';

const API_HANDLERS = [
    handleCf, handlePlacement, handleSystem, handleOptimizedDomains,
    handleDns, handleRoutes, handleStatusApi, handleViewers,
];

export async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    if (env.DB) await ensureSchema(env);

    const pub = await handlePublic(request, env, ctx, url);
    if (pub) return pub;

    const blocked = await requireAuth(request, env, url);
    if (blocked) return blocked;

    if (url.pathname === '/') {
        const cacheHeaders = { ETag: HTML_UI_ETAG, 'Cache-Control': 'private, max-age=0, must-revalidate' };
        if (request.headers.get('If-None-Match') === HTML_UI_ETAG) return new Response(null, { status: 304, headers: cacheHeaders });
        return new Response(HTML_UI, { headers: { 'Content-Type': 'text/html;charset=UTF-8', ...cacheHeaders } });
    }

    if (url.pathname.startsWith('/api/')) {
        for (const fn of API_HANDLERS) {
            const res = await fn(request, env, ctx, url);
            if (res) return res;
        }
    }
    return proxyRequest(request, env, ctx, url);
}
