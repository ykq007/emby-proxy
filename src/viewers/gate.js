import { requestCountry } from '../proxy/request-gate.js';
import { dbFirst, rateLimitFixedWindow, resp429 } from '../db/helpers.js';
import { isBrowserUa, BROWSER_BLOCKED_MESSAGE } from '../emby/headers.js';
import { TOKEN_PREFIX, resolveViewer, findViewerForLogin, verifyPassword, issueToken, revokeToken, changeOwnPassword, randomHex } from './store.js';
import { clientIdentity, identityHeaders, getDeviceSession, loginDevice, dropDeviceSession } from './upstream.js';
import { acquireSlot, heartbeatSlot, releaseSlot, holdSlot } from './limits.js';
import Sync from './sync.mjs';
import { recordPlayback, setUserData, applyUserData, overlayJson, localFilterRows, datePlayedPage, resumeIds, buildNextUp } from './watch.js';

const re = s => new RegExp('^\\/(?:emby\\/)?' + s + '$', 'i');
const LOGIN = re('Users\\/AuthenticateByName');
const LOGOUT = re('Sessions\\/Logout');
const PLAYBACK_INFO = re('Items\\/([^/]+)\\/PlaybackInfo');
const SESSION_PLAYING = re('Sessions\\/Playing(?:\\/(Progress|Stopped))?');
const STREAM = /^\/(?:emby\/)?(?:Videos|Audio)\/([^/]+)\//i;
const PLAYED_ITEM = re('Users\\/[^/]+\\/PlayedItems\\/([^/]+)');
const FAVORITE_ITEM = re('Users\\/[^/]+\\/FavoriteItems\\/([^/]+)');
const ITEM_USERDATA = re('Users\\/[^/]+\\/Items\\/([^/]+)\\/UserData');
const HIDE_FROM_RESUME = re('Users\\/[^/]+\\/Items\\/([^/]+)\\/HideFromResume');
const POST_DELETE = /^(.+)\/Delete$/i;
const RESUME = re('(?:Users\\/[^/]+\\/)?Items\\/Resume');
const NEXT_UP = re('Shows\\/NextUp');
const ITEMS_QUERY = re('(?:Users\\/[^/]+\\/)?Items');
const PASSWORD = re('Users\\/[^/]+\\/Password');
const USER_OBJECT = re('Users\\/([^/]+)');
const VIEWS = re('(?:Users\\/[^/]+\\/Views|Library\\/MediaFolders|Library\\/VirtualFolders|Library\\/SelectableMediaFolders)');
const ROOT_ITEMS = re('Users\\/[^/]+\\/Items');
const DENIED = [
    [/^DELETE$/, re('Items(?:\\/.*)?')],
    [/^(POST|DELETE)$/, re('Users\\/(?:New|[^/]+\\/Policy|[^/]+\\/EasyPassword|[^/]+)')],
    [/./, re('System\\/(?:Restart|Shutdown)')],
    [/^(POST|DELETE)$/, re('(?:Plugins|Packages)(?:\\/.*)?')],
];

const answer = r => ({ $: r.ok ? 'Ok' : r.status === 401 ? 'Expired' : 'Failed' });
const landed = r => Sync.landed(answer(r)).viewer;
const unauthorized = () => Response.json({ message: 'Unauthorized' }, { status: 401 });
const browserBlocked = () => Response.json({ message: BROWSER_BLOCKED_MESSAGE }, { status: 403 });
const corsJson = data => Response.json(data, { headers: { 'Access-Control-Allow-Origin': '*' } });

function extractToken(request, url) {
    const h = request.headers;
    const direct = h.get('X-Emby-Token') || h.get('X-MediaBrowser-Token');
    if (direct) return direct;
    for (const [k, v] of url.searchParams) if (/^(api_?key|x-emby-token)$/i.test(k) && v) return v;
    for (const name of ['X-Emby-Authorization', 'Authorization']) {
        const m = /Token="?([^",\s]+)"?/i.exec(h.get(name) || '');
        if (m) return m[1];
    }
    return null;
}

export function swapToken(request, from, to) {
    const u = new URL(request.url);
    for (const [k, v] of [...u.searchParams]) if (v === from) u.searchParams.set(k, to);
    const req = new Request(u, request);
    for (const [k, v] of [...req.headers]) if (v.includes(from)) req.headers.set(k, v.split(from).join(to));
    return req;
}

async function readBody(request) {
    const raw = await request.clone().text().catch(() => '');
    try { return JSON.parse(raw); } catch { return Object.fromEntries(new URLSearchParams(raw)); }
}

export async function handleViewerRequest(request, env, ctx, opts) {
    const { prefix, path, url } = opts;
    if (request.method === 'POST' && LOGIN.test(path)) return viewerLogin(request, env, opts);
    const token = extractToken(request, url);
    if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
    if (isBrowserUa(request.headers.get('User-Agent'))) return browserBlocked();
    const s = await resolveViewer(env, prefix, token);
    if (!s) return unauthorized();
    if (request.method === 'POST' && PASSWORD.test(path)) {
        const b = await readBody(request);
        return (await changeOwnPassword(env, s, b.CurrentPw ?? b.CurrentPassword, b.NewPw ?? b.NewPassword))
            ? new Response(null, { status: 204 }) : unauthorized();
    }

    const pd = request.method === 'POST' ? POST_DELETE.exec(path) : null;
    const m = pd ? 'DELETE' : request.method, p = pd ? pd[1] : path;
    if (DENIED.some(([dm, dp]) => dm.test(m) && dp.test(p))) {
        return Response.json({ message: 'Forbidden for viewer accounts' }, { status: 403 });
    }

    const device = s.deviceId || clientIdentity(request, url).deviceId || token;
    let up = await getDeviceSession(env, prefix, device);
    if (!up) {
        const fresh = await loginDevice(env, prefix, { ...clientIdentity(request, url), deviceId: device });
        if (fresh.error) return Response.json({ message: fresh.error }, { status: 503 });
        up = fresh;
    }

    const country = requestCountry(request);
    const forward = req => {
        const next = swapToken(req, token, up.token);
        if (country) next.headers.set('cf-ipcountry', country);
        return opts.forward(next);
    };
    const send = async req => {
        const retry = req.body ? req.clone() : req;
        let r = await forward(req);
        if (Sync.retry(answer(r))) {
            await dropDeviceSession(env, prefix, device);
            const fresh = await loginDevice(env, prefix, up.ident);
            if (!fresh.error) { up = fresh; r = await forward(retry); }
        }
        return r;
    };
    const upJson = async pathQuery => {
        const r = await send(new Request(`${url.origin}/${prefix}/emby${pathQuery}`, { headers: identityHeaders(up.ident, token) }));
        return r.ok ? r.json().catch(() => null) : null;
    };

    if (request.method === 'POST' && LOGOUT.test(path)) {
        await send(request).catch(() => null);
        await dropDeviceSession(env, prefix, device);
        await revokeToken(env, token);
        return new Response(null, { status: 204 });
    }

    const fetchItem = id => upJson(`/Users/${up.userId}/Items/${encodeURIComponent(id)}`);
    const v = { env, ctx, s, token, url, path, method: request.method, get up() { return up; } };
    let mm;

    if ((m === 'GET' || m === 'HEAD') && (mm = STREAM.exec(path))) {
        const blocked = await holdSlot(env, s, device, mm[1], path);
        if (blocked) return blocked;
    }
    if ((mm = PLAYBACK_INFO.exec(path))) {
        const blocked = await acquireSlot(env, s, device, mm[1]);
        if (blocked) return blocked;
        const r = await send(request);
        if (!r.ok) await releaseSlot(env, s, device);
        return finish(v, r);
    }
    if (m === 'POST' && (mm = SESSION_PLAYING.exec(path))) {
        const kind = (mm[1] || 'playing').toLowerCase(), body = await readBody(request), r = await send(request);
        const work = [kind === 'stopped' ? releaseSlot(env, s, device) : heartbeatSlot(env, s, device)];
        if (landed(r)) work.push(recordPlayback(env, s, kind, body, fetchItem));
        const all = Promise.all(work).catch(e => console.log('viewer watch write failed:', e.message));
        if (ctx?.waitUntil) ctx.waitUntil(all); else await all;
        return r;
    }
    if ((m === 'POST' || m === 'DELETE') && ((mm = PLAYED_ITEM.exec(p)) || (mm = FAVORITE_ITEM.exec(p)))) {
        return userDataWrite(v, await send(request), mm[1], PLAYED_ITEM.test(p) ? { played: m === 'POST' } : { favorite: m === 'POST' }, fetchItem);
    }
    if (m === 'POST' && (mm = HIDE_FROM_RESUME.exec(path))) {
        return userDataWrite(v, await send(request), mm[1], { resumeHidden: (url.searchParams.get('Hide') ?? 'true').toLowerCase() !== 'false' }, fetchItem);
    }
    if (m === 'POST' && (mm = ITEM_USERDATA.exec(path))) {
        const b = await readBody(request), flags = {};
        if (b.Played !== undefined) flags.played = !!b.Played;
        if (b.IsFavorite !== undefined) flags.favorite = !!b.IsFavorite;
        if (b.PlaybackPositionTicks !== undefined) flags.position = b.PlaybackPositionTicks;
        return userDataWrite(v, await send(request), mm[1], flags, fetchItem);
    }
    if (m === 'GET' && RESUME.test(path)) {
        const { ids, total } = await resumeIds(env, s, url.searchParams);
        let items = [];
        if (ids.length) {
            const q = new URLSearchParams();
            for (const k of ['Fields', 'EnableImageTypes', 'ImageTypeLimit', 'EnableImages', 'EnableUserData', 'MediaTypes', 'IncludeItemTypes']) {
                if (url.searchParams.get(k)) q.set(k, url.searchParams.get(k));
            }
            q.set('Ids', ids.join(','));
            const byId = new Map((((await upJson(`/Users/${up.userId}/Items?${q}`))?.Items) || []).map(it => [String(it.Id), it]));
            items = ids.map(id => byId.get(id)).filter(Boolean);
        }
        return corsJson(await overlayJson(env, s, { Items: items, TotalRecordCount: total }));
    }
    if (m === 'GET' && NEXT_UP.test(path)) {
        const fields = url.searchParams.get('Fields') || '';
        const data = await buildNextUp(env, s, url.searchParams, async sid =>
            (await upJson(`/Shows/${encodeURIComponent(sid)}/Episodes?UserId=${up.userId}&Fields=${encodeURIComponent(fields)}`))?.Items);
        return corsJson(await overlayJson(env, s, data));
    }
    if (m === 'GET' && ITEMS_QUERY.test(path)) {
        const params = new URLSearchParams(url.search), rows = await localFilterRows(env, s, params);
        if (rows !== null) {
            const page = datePlayedPage(params, rows), ids = page ? page.ids : rows.map(x => String(x.item_id));
            if (!ids.length) return corsJson({ Items: [], TotalRecordCount: page ? page.total : 0 });
            params.set('Ids', ids.join(','));
            const u = new URL(request.url); u.search = params.toString();
            return finish(v, await send(new Request(u, request)), page && (data => {
                if (!Array.isArray(data?.Items)) return;
                const byId = new Map(data.Items.map(it => [String(it.Id), it]));
                data.Items = page.ids.map(id => byId.get(id)).filter(Boolean);
                data.TotalRecordCount = page.total;
            }));
        }
    }
    return finish(v, await send(request));
}

async function userDataWrite(v, r, itemId, flags, fetchItem) {
    if (!landed(r)) return r;
    const row = await setUserData(v.env, v.s, itemId, flags, fetchItem);
    const ud = await r.clone().json().catch(() => null);
    if (!ud || typeof ud !== 'object') return r;
    const headers = new Headers(r.headers); headers.delete('Content-Length');
    return new Response(JSON.stringify(applyUserData(ud, row)), { status: r.status, headers });
}

async function swapBack(r, upToken, token, path, edit = null) {
    if (r.status === 101 || r.webSocket) return r;
    const ct = r.headers.get('content-type') || '';
    const textual = /json|mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)$/i.test(String(path).split('?')[0]);
    const loc = r.headers.get('Location') || '';
    if (!textual && !loc.includes(upToken)) return r;
    const headers = new Headers(r.headers);
    if (loc) headers.set('Location', loc.split(upToken).join(token));
    if (!textual) return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
    let text = (await r.text()).split(upToken).join(token);
    if (edit) text = await edit(text);
    headers.delete('Content-Length');
    return new Response(text, { status: r.status, statusText: r.statusText, headers });
}

function finish(v, r, reshape = null) {
    const { up, token } = v;
    const json = r.ok && v.method === 'GET' && /json/i.test(r.headers.get('content-type') || '');
    return swapBack(r, up.token, token, v.path, json ? async text => {
        try {
            let data = hideLibraries(v, JSON.parse(text));
            await overlayJson(v.env, v.s, data);
            if (reshape) reshape(data);
            if (USER_OBJECT.exec(v.path) && data?.Id === up.userId) viewerize(data, v.s);
            return JSON.stringify(data);
        } catch { return text; }
    } : null);
}

function hideLibraries(v, data) {
    const hidden = v.s.hidden;
    if (!hidden.size) return data;
    const isViews = VIEWS.test(v.path), isRoot = ROOT_ITEMS.test(v.path) && !v.url.searchParams.get('ParentId');
    if (!isViews && !isRoot) return data;
    const keep = x => !x || !hidden.has(String(x.Id ?? x.ItemId ?? '')) ||
        (isRoot && !isViews && !['CollectionFolder', 'UserView'].includes(x.Type));
    if (Array.isArray(data)) return data.filter(keep);
    if (Array.isArray(data?.Items)) {
        const before = data.Items.length;
        data.Items = data.Items.filter(keep);
        if (typeof data.TotalRecordCount === 'number') data.TotalRecordCount -= before - data.Items.length;
    }
    return data;
}

function viewerize(user, s) {
    user.Name = s.username;
    delete user.PrimaryImageTag;
    user.Policy = { ...(user.Policy || {}), IsAdministrator: false, EnableContentDeletion: false, EnableContentDeletionFromFolders: [] };
    return user;
}

async function viewerLogin(request, env, opts) {
    const b = await readBody(request), username = b.Username ?? b.username;
    if (!username) return null;
    const row = await findViewerForLogin(env, opts.prefix, username);
    if (!row) return null;
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '', now = Date.now();
    if (ip) {
        const ban = await dbFirst(env, `SELECT until FROM ip_bans WHERE ip = ?`, ip);
        if (ban && ban.until > now) return resp429(ban.until - now);
    }
    if (!row.enabled || !(await verifyPassword(b.Pw ?? b.Password ?? b.pw ?? '', row.password))) {
        return (ip && await rateLimitFixedWindow(env, ip, now, { table: 'auth_rl', minuteLimit: 12, hourlyLimit: 100, banMs: 3600000, reason: 'viewer-bruteforce' })) || unauthorized();
    }
    if (isBrowserUa(request.headers.get('User-Agent'))) return browserBlocked();
    const ident = clientIdentity(request, opts.url);
    if (!ident.deviceId) ident.deviceId = 'ev-' + randomHex(8);
    const up = await loginDevice(env, opts.prefix, ident);
    if (up.error) return Response.json({ message: up.error }, { status: 503 });
    const token = await issueToken(env, row.id, opts.prefix, ident.deviceId);
    return corsJson({
        User: viewerize({
            Name: row.username, ServerId: up.serverId, Id: up.userId,
            HasPassword: true, HasConfiguredPassword: true, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
            Policy: {
                IsHidden: false, IsDisabled: false, EnableUserPreferenceAccess: true, EnableContentDownloading: true,
                EnableRemoteAccess: true, EnableLiveTvAccess: true, EnableLiveTvManagement: false, EnableMediaPlayback: true,
                EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
                EnableSyncTranscoding: true, EnableMediaConversion: true, EnableAllDevices: true, EnableAllChannels: true,
                EnableAllFolders: true, EnablePublicSharing: false, InvalidLoginAttemptCount: 0, RemoteClientBitrateLimit: 0,
            },
            Configuration: {
                PlayDefaultAudioTrack: true, DisplayMissingEpisodes: false, EnableLocalPassword: false, HidePlayedInLatest: true,
                RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true,
            },
        }, { username: row.username }),
        AccessToken: token,
        ServerId: up.serverId,
        SessionInfo: {
            UserId: up.userId, UserName: row.username, ServerId: up.serverId, Id: randomHex(16),
            DeviceId: ident.deviceId, DeviceName: ident.device, Client: ident.client, ApplicationVersion: ident.version,
            SupportsRemoteControl: false, PlayableMediaTypes: ['Audio', 'Video'], SupportedCommands: [],
        },
    });
}
