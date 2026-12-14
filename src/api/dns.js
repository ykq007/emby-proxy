import { createCfApi } from '../cf/api.js';

const cfErr = (res) => res.errors ? JSON.stringify(res.errors) : res.error;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g;
const IPV6_RE = /(?:[A-F0-9]{1,4}:){7}[A-F0-9]{1,4}|(?:[A-F0-9]{1,4}:)*:[A-F0-9]{1,4}(?::[A-F0-9]{1,4})*/gi;
const isPublicV4 = (ip) => !ip.startsWith('10.') && !ip.startsWith('192.168.') && !ip.startsWith('127.');
const bracketV6 = (ip) => (ip.includes(':') && !ip.startsWith('[')) ? `[${ip}]` : ip;

function shuffleSample(set, limit) {
    const arr = Array.from(set);
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return { success: true, ips: arr.slice(0, limit), totalCount: arr.length };
}

export async function handleDns(request, env, ctx, url, deps = {}) {
    const cfApi = deps.cfApi || createCfApi(env);
    const { CF_API_TOKEN: token, CF_ZONE_ID: zoneId, CF_DOMAIN: domain } = env;
    const hasDnsEnv = !!(token && zoneId && domain);

    if (url.pathname === '/api/dns-ready' && request.method === 'GET') {
        return Response.json({ success: true, ready: hasDnsEnv, domain: domain || '' });
    }

    if (url.pathname === '/api/dns/replace' && request.method === 'POST') {
        try {
            const newDomain = String((await request.json()).domain || '').trim().toLowerCase();
            if (!newDomain) return Response.json({ success: false, error: '缺少目标域名' }, { status: 400 });
            if (!hasDnsEnv) return Response.json({ success: false, error: '缺少环境变量 CF_API_TOKEN / CF_ZONE_ID / CF_DOMAIN' }, { status: 400 });

            const listRes = await cfApi.rest(`/zones/${zoneId}/dns_records?name=${domain}`);
            if (!listRes.ok) return Response.json({ success: false, error: 'CF 拉取记录失败: ' + cfErr(listRes) }, { status: 502 });

            const oldRecords = (listRes.result || []).filter(r => ['A', 'AAAA', 'CNAME'].includes(r.type));
            const record = { type: 'CNAME', name: domain, content: newDomain, ttl: 60, proxied: false };
            const cname = oldRecords.find(r => r.type === 'CNAME');
            let postRes;
            if (cname) {
                postRes = await cfApi.rest(`/zones/${zoneId}/dns_records/${cname.id}`, { method: 'PUT', body: record });
            } else {
                for (const r of oldRecords) await cfApi.rest(`/zones/${zoneId}/dns_records/${r.id}`, { method: 'DELETE' });
                postRes = await cfApi.rest(`/zones/${zoneId}/dns_records`, { method: 'POST', body: record });
            }
            if (!postRes.ok) return Response.json({ success: false, error: 'CF 写入失败: ' + cfErr(postRes) }, { status: 502 });
            return Response.json({ success: true, name: domain, content: newDomain, replaced: oldRecords.length });
        } catch (e) { return Response.json({ success: false, error: e.message }, { status: 500 }); }
    }

    if (url.pathname === '/api/get-dns') {
        if (!hasDnsEnv) return Response.json({ success: false, error: '缺少 DNS 环境变量' });
        try {
            const getRes = await cfApi.rest(`/zones/${zoneId}/dns_records?name=${domain}`);
            return getRes.ok ? Response.json({ success: true, result: getRes.result })
                : Response.json({ success: false, error: 'CF API 拒绝: ' + cfErr(getRes) });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (url.pathname === '/api/update-dns' && request.method === 'POST') {
        const { ips } = await request.json();
        if (!hasDnsEnv) return Response.json({ success: false, error: '缺少 DNS 环境变量' });
        try {
            const getRes = await cfApi.rest(`/zones/${zoneId}/dns_records?name=${domain}`);
            if (!getRes.ok) throw new Error('获取现有 DNS 记录失败');
            for (const r of getRes.result.filter(r => ['A', 'AAAA', 'CNAME'].includes(r.type))) {
                await cfApi.rest(`/zones/${zoneId}/dns_records/${r.id}`, { method: 'DELETE' });
            }
            for (const ip of ips) {
                const content = ip.replace(/[\[\]]/g, '');
                const type = content.includes(':') ? 'AAAA' : /[a-zA-Z]/.test(content) ? 'CNAME' : 'A';
                const postRes = await cfApi.rest(`/zones/${zoneId}/dns_records`, { method: 'POST', body: { type, name: domain, content, ttl: 60, proxied: false } });
                if (!postRes.ok) throw new Error('记录提交失败: ' + cfErr(postRes));
            }
            return Response.json({ success: true, message: '✅ 成功！' });
        } catch (e) { return Response.json({ success: false, error: e.message }); }
    }

    if (url.pathname === '/api/get-custom-api-ips') {
        try {
            const apiUrl = url.searchParams.get('url');
            if (!apiUrl) throw new Error('缺少 URL');
            const text = await (await fetch(apiUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
            const validIPs = new Set();
            try {
                const json = JSON.parse(text);
                if (Array.isArray(json?.data)) json.data.forEach(item => { if (item.ip) validIPs.add(bracketV6(item.ip)); });
            } catch {}
            if (!validIPs.size) {
                (text.match(IPV4_RE) || []).filter(isPublicV4).forEach(ip => validIPs.add(ip));
                (text.match(IPV6_RE) || []).filter(ip => ip.length > 7 && ip.includes(':') && !ip.startsWith('::1')).forEach(ip => validIPs.add(bracketV6(ip)));
            }
            return Response.json(shuffleSample(validIPs, 15));
        } catch (e) { return Response.json({ success: false, error: e.message }, { status: 500 }); }
    }

    if (url.pathname === '/api/get-remote-ips') {
        try {
            const reqType = (url.searchParams.get('type') || 'all').toLowerCase();
            const validIPs = new Set();
            if (['all', '电信', '联通', '移动', '多线', 'ipv6'].includes(reqType)) {
                try {
                    const res1 = await fetch('https://api.uouin.com/cloudflare.html', { headers: { 'User-Agent': 'Mozilla/5.0' } });
                    if (res1.ok) {
                        const clean = (await res1.text()).replace(/<[^>]+>/g, ' ');
                        const regex = /(电信|联通|移动|多线|ipv6)\s+((?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-fA-F0-9]{1,4}:)+[a-fA-F0-9]{1,4})/gi;
                        for (let m; (m = regex.exec(clean)) !== null;) {
                            if (reqType === 'all' || reqType === m[1].toLowerCase()) validIPs.add(bracketV6(m[2]));
                        }
                    }
                } catch {}
            }
            if (['all', '优选'].includes(reqType)) {
                try {
                    const res2 = await fetch('https://raw.githubusercontent.com/ZhiXuanWang/cf-speed-dns/refs/heads/main/ipTop10.html', { headers: { 'User-Agent': 'Mozilla/5.0' } });
                    if (res2.ok) ((await res2.text()).match(IPV4_RE) || []).filter(isPublicV4).forEach(ip => validIPs.add(ip));
                } catch {}
            }
            return Response.json(shuffleSample(validIPs, 10));
        } catch (e) { return Response.json({ success: false, error: e.message }, { status: 500 }); }
    }

    return null;
}
