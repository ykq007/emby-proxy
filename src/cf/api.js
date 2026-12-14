// Unified Cloudflare REST + GraphQL adapter.
export const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
export const DEFAULT_CF_TIMEOUT_MS = 15000;

function cfErrorMessage(data, fallback) {
    return data && Array.isArray(data.errors) && data.errors.length
        ? data.errors.map(e => (e && e.message) || String(e)).join('; ')
        : fallback;
}

export function createCfApi(env, options = {}) {
    const token = env && env.CF_API_TOKEN;
    const defaultTimeoutMs = options.timeoutMs || DEFAULT_CF_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl || fetch;

    async function call(url, init, timeoutMs, fallbackMsg, onSuccess) {
        if (!token) return { ok: false, reason: 'missing-token', error: '缺少 CF_API_TOKEN 环境变量' };
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let res;
        try {
            res = await fetchImpl(url, { ...init, signal: ctrl.signal });
        } catch (e) {
            return { ok: false, reason: e.name === 'AbortError' ? 'timeout' : 'network-error', error: e.message };
        } finally {
            clearTimeout(timer);
        }
        let data = null;
        try { data = await res.json(); } catch (_) { /* non-JSON body */ }
        const ok = onSuccess(res, data);
        if (!ok) {
            return {
                ok: false, reason: 'api-error', status: res.status,
                errors: (data && data.errors) || null,
                error: cfErrorMessage(data, `${fallbackMsg} (HTTP ${res.status})`),
            };
        }
        return ok;
    }

    function rest(path, init = {}) {
        const { method = 'GET', body, isForm = false, headers = {}, timeoutMs = defaultTimeoutMs } = init;
        const reqHeaders = { Authorization: `Bearer ${token}`, ...headers };
        let reqBody;
        if (body !== undefined) {
            reqBody = isForm ? body : JSON.stringify(body);
            if (!isForm) reqHeaders['Content-Type'] = 'application/json';
        }
        return call(
            `${CF_API_BASE}${path}`,
            { method, headers: reqHeaders, body: reqBody },
            timeoutMs,
            'CF API 请求失败',
            (res, data) => res.ok && data && data.success === true ? { ok: true, status: res.status, result: data.result } : null,
        );
    }

    function graphql(query, variables, init = {}) {
        const payload = variables !== undefined ? { query, variables } : { query };
        return call(
            `${CF_API_BASE}/graphql`,
            { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
            init.timeoutMs || defaultTimeoutMs,
            'CF GraphQL 请求失败',
            (res, data) => res.ok && data && !(data.errors && data.errors.length) ? { ok: true, status: res.status, data: data.data } : null,
        );
    }

    return { rest, graphql };
}
