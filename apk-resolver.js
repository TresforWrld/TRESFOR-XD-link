/* Fresh APK download resolver.
   GET /apk-download?package=<pkg>
   Resolves a fresh Uptodown signed file URL server-side at click time
   (stored dw.uptodown token URLs expire / are IP-bound and 404 on the
   user's phone), then PROXY-STREAMS the file through this domain.
   The user is never redirected to any third-party site: the download
   occurs in-site with Content-Disposition: attachment. Range supported.
   Falls back to APKPure's direct endpoint if Uptodown resolution fails.

   AUTO-UPDATE: the stored appId/fileId in apk-sources.json pin one file
   version, so before minting a token we re-scrape the app's Uptodown
   source page for the CURRENT latest app/file id (cached 6h per package,
   stored ids are the fallback on any scrape failure). A new release is
   therefore served automatically, with no redeploy and no catalog
   refresh needed for the download itself. The catalog refresh script
   (anicadetech-site/tools/refresh-apk-catalog.py) keeps the displayed
   version/size/updated metadata and the stored ids in sync. */
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sources = require('./apk-sources.json');
const { recordDownload, isDownloadStart } = require('./apk-counts');

const UA = 'Dalvik/2.1.0 (Linux; U; Android 16; Pixel 8 Pro Build/BP4A.260205.001)';
const HMAC_KEY = process.env.UPTODOWN_HMAC_KEY || 'MDGMXUMdvHJBG/vjdFgmqX6LUdy7ecfwvYNd0gyfOCs=';
const CLIENT_VERSION = process.env.UPTODOWN_CLIENT_VERSION || '739';
// Keep-alive: the eAPI bearer token is bound to the egress IP that minted
// it, so auth + downloadUrl must reuse the same connection.
const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
const cache = new Map(); // pkg -> {url, at}
const latestIds = new Map(); // pkg -> {appId, fileId, at} scraped latest
const LATEST_TTL_MS = 6 * 60 * 60 * 1000;
const hits = new Map(); // ip -> [timestamps]

function request(method, url, headers, body, useAgent = true) {
    return new Promise((resolve, reject) => {
        const opts = { method, headers, timeout: 20000 };
        if (useAgent) opts.agent = agent;
        const req = https.request(url, opts, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
            res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

function parseLatestIds(html) {
    const m = String(html || '').match(/data-app-id="(\d+)"\s+data-file-id="(\d+)"/)
        || String(html || '').match(/data-code="(\d+)"[^>]*data-file-id="(\d+)"/);
    return m ? { appId: m[1], fileId: m[2] } : null;
}

// Current latest app/file id from the source page (6h cache per package).
// Any failure returns the stored ids, so downloads never break because
// the metadata scrape did. A scraped fileId older than the stored one is
// ignored (variant switch / stale page), matching the refresh script.
async function latestEntryIds(pkg, entry) {
    const stored = { appId: entry.appId, fileId: entry.fileId };
    if (!entry.source) return stored;
    const hit = latestIds.get(pkg);
    if (hit && Date.now() - hit.at < LATEST_TTL_MS) return hit;
    try {
        // Plain request (no keep-alive agent): only the eAPI auth +
        // downloadUrl pair must share a connection/egress IP.
        const page = await request('GET', entry.source, {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'
        }, null, false);
        if (page.status !== 200) throw new Error('source page ' + page.status);
        const scraped = parseLatestIds(page.body);
        if (!scraped) throw new Error('app/file id not found');
        if (stored.fileId && Number(scraped.fileId) < Number(stored.fileId)) {
            throw new Error('scraped fileId older than stored');
        }
        const fresh = { ...scraped, at: Date.now() };
        latestIds.set(pkg, fresh);
        if (stored.fileId && scraped.fileId !== String(stored.fileId)) {
            console.log('[APK-LATEST]', pkg, 'fileId', stored.fileId, '->', scraped.fileId);
        }
        return fresh;
    } catch (err) {
        console.error('[APK-LATEST]', pkg, err?.message || err, '(using stored ids)');
        // Cache the fallback briefly so a blocked source is not hammered.
        latestIds.set(pkg, { ...stored, at: Date.now() - LATEST_TTL_MS + 15 * 60 * 1000 });
        return stored;
    }
}

async function uptodownFileUrl(pkg, entry) {
    const { appId, fileId } = await latestEntryIds(pkg, entry);
    if (!appId || !fileId) throw new Error('app/file id not found');
    for (let attempt = 0; attempt < 3; attempt++) {
        const identifier = crypto.randomBytes(16).toString('hex');
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = crypto.createHmac('sha256', HMAC_KEY).update(ts).digest('hex');
        const form = new URLSearchParams({
            identifier, id_plataforma: '13', lang: 'en', unixtime: ts, hmac: sig
        }).toString();
        const baseHeaders = {
            'User-Agent': UA,
            'Identificador': 'Uptodown_Android',
            'Identificador-Version': CLIENT_VERSION
        };
        const auth = await request('POST',
            `https://www.uptodown.app/eapi/auth/token?identifier=${identifier}`,
            { ...baseHeaders, 'Content-Type': 'application/x-www-form-urlencoded' }, form);
        if (auth.status !== 200) continue;
        const token = JSON.parse(auth.body).token;
        if (!token) continue;
        const dl = await request('GET',
            `https://www.uptodown.app/eapi/apps/${appId}/file/${fileId}/downloadUrl`,
            { ...baseHeaders, 'Authorization': 'Bearer ' + token });
        if (dl.status === 401) continue; // egress IP changed; re-auth
        if (dl.status !== 200) throw new Error('downloadUrl ' + dl.status);
        const url = JSON.parse(dl.body)?.data?.downloadURL;
        if (url && /^https:\/\/dw\.uptodown\./.test(url)) return url;
        throw new Error('no downloadURL');
    }
    throw new Error('uptodown auth rejected');
}

async function resolvePackage(pkg, forceFresh = false) {
    const entry = sources[pkg];
    if (!entry) return null;
    const hit = cache.get(pkg);
    if (!forceFresh && hit && Date.now() - hit.at < 90 * 1000) return hit.url;
    let url = null;
    if (entry.source) {
        try { url = await uptodownFileUrl(pkg, entry); }
        catch (err) { console.error('[APK-RESOLVE]', pkg, err?.message || err); url = null; }
    }
    if (url) {
        cache.set(pkg, { url, at: Date.now() });
        return url;
    }
    // Fallback is never cached: a bad APKPure response must not poison
    // retries for the next 90 seconds (the SoundCloud bundle 502).
    const fmt = entry.format === 'XAPK' ? 'XAPK' : 'APK';
    return `https://d.apkpure.com/b/${fmt}/${encodeURIComponent(pkg)}?version=latest`;
}

function rateLimited(ip) {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < 60 * 1000);
    list.push(now);
    hits.set(ip, list);
    return list.length > 120;
}

let activeStreams = 0;
const MAX_STREAMS = 8;

// Fetch upstream server-side (same egress that minted the token, so the
// IP-bound signed URL works), following redirects internally only.
function fetchUpstream(target, rangeHeaders, redirects = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(target, {
            agent,
            timeout: 30000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36',
                'Accept': '*/*',
                ...rangeHeaders
            }
        }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
                res.resume();
                const next = new URL(res.headers.location, target).toString();
                return resolve(fetchUpstream(next, rangeHeaders, redirects + 1));
            }
            resolve(res);
        });
        req.on('timeout', () => req.destroy(new Error('upstream timeout')));
        req.on('error', reject);
    });
}

// ANICADE's own apps are not in apk-sources.json (no Uptodown source):
// serve their bundled APKs directly. Without this the Store app's
// self-update (and every own-app update) hit /apk-download and got 404
// "unknown package" (2026-12-28).
const OWN_APKS = {
    'xyz.anicade.store': 'anicade-store-apk.b64',
    'xyz.anicade.runner': 'anicade-runner-apk.b64',
    'xyz.anicade.launcher': 'anicade-launcher-apk.b64',
    'xyz.anicade.wallpapers': 'anipin-apk.b64',
    'xyz.anicade.widgets': 'anicade-widgets-apk.b64',
    'xyz.anicade.agent': 'anicade-agent-apk.b64',
    'xyz.anicade.animate': 'anicade-animate-apk.b64',
    'animeanicade.app': 'anicade-apk.b64'
};
const ownCache = {};
function serveOwnApk(req, res, pkg) {
    const file = path.join(__dirname, OWN_APKS[pkg]);
    const stat = fs.statSync(file);
    let cached = ownCache[pkg];
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        const body = Buffer.from(fs.readFileSync(file, 'utf8'), 'base64');
        cached = ownCache[pkg] = {
            mtimeMs: stat.mtimeMs, size: stat.size, body,
            sha256: crypto.createHash('sha256').update(body).digest('hex')
        };
    }
    if (isDownloadStart(req)) recordDownload(pkg, req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
    const etag = '"' + cached.sha256 + '"';
    const headers = {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${pkg}.apk"`,
        'Cache-Control': 'no-store', 'ETag': etag, 'Accept-Ranges': 'bytes'
    };
    const ifRange = (req.headers['if-range'] || '').replace(/^W\//, '').trim();
    const range = (!ifRange || ifRange === etag) ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') : null;
    if (range) {
        const start = parseInt(range[1], 10);
        if (start >= cached.body.length) {
            res.writeHead(416, { ...headers, 'Content-Range': `bytes */${cached.body.length}` });
            return res.end();
        }
        const end = range[2] ? Math.min(parseInt(range[2], 10), cached.body.length - 1) : cached.body.length - 1;
        res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${cached.body.length}` });
        return res.end(req.method === 'HEAD' ? undefined : cached.body.subarray(start, end + 1));
    }
    res.writeHead(200, { ...headers, 'Content-Length': cached.body.length });
    return res.end(req.method === 'HEAD' ? undefined : cached.body);
}

async function handleApkDownload(req, res, url) {
    const pkg = url.searchParams.get('package') || '';
    if (/^[A-Za-z0-9_.]+$/.test(pkg) && OWN_APKS[pkg]) {
        try { return serveOwnApk(req, res, pkg); } catch (err) {
            console.error('[OWN-APK]', pkg, err?.message || err);
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'download unavailable, try again' }));
        }
    }
    if (!/^[A-Za-z0-9_.]+$/.test(pkg) || !sources[pkg]) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unknown package' }));
    }
    if (rateLimited(req.socket.remoteAddress || '')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'too many requests' }));
    }
    if (activeStreams >= MAX_STREAMS) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' });
        return res.end(JSON.stringify({ error: 'busy, try again in a moment' }));
    }
    const rangeHeaders = {};
    if (req.headers.range) rangeHeaders.Range = req.headers.range;
    if (req.headers['if-range']) rangeHeaders['If-Range'] = req.headers['if-range'];
    try {
        let upstream = null;
        // Retry with a freshly minted URL on ANY upstream failure (expired
        // signed URL, 429, upstream 5xx, range mismatch), not only 403/404.
        // A 416 (resume offset at/past EOF) is passed through to the client;
        // it must never become a silent full-file restart.
        let sendRange = rangeHeaders;
        for (let attempt = 0; attempt < 3; attempt++) {
            const target = await resolvePackage(pkg, attempt > 0);
            try {
                upstream = await fetchUpstream(target, sendRange);
            } catch (err) {
                console.error('[APK-UPSTREAM]', pkg, err?.message || err);
                cache.delete(pkg);
                upstream = null;
                if (attempt < 2) continue;
                throw err;
            }
            if ([200, 206].includes(upstream.statusCode)) break;
            if (upstream.statusCode === 416) {
                // Resume offset at/past EOF: pass 416 through so the client
                // validates its finished file. Converting this to a 200
                // full-file restart caused the 99%-restart loop (2026-12-28).
                const cr = upstream.headers['content-range'];
                upstream.resume();
                res.writeHead(416, { 'Content-Range': cr || 'bytes */*', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
                return res.end();
            }
            console.error('[APK-UPSTREAM]', pkg, 'status', upstream.statusCode, 'attempt', attempt + 1);
            upstream.resume();
            cache.delete(pkg);
            upstream = null;
        }
        if (!upstream || ![200, 206].includes(upstream.statusCode)) {
            if (upstream) upstream.resume();
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'download unavailable, try again' }));
        }
        const headers = {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Disposition': `attachment; filename="${pkg}.apk"`,
            'Cache-Control': 'no-store',
            'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
            'X-Content-Type-Options': 'nosniff'
        };
        for (const h of ['content-length', 'content-range', 'etag', 'last-modified']) {
            if (upstream.headers[h]) headers[h.replace(/(^|-)(\w)/g, (m, a, b) => a + b.toUpperCase())] = upstream.headers[h];
        }
        if (isDownloadStart(req)) recordDownload(pkg, req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        activeStreams++;
        let done = false;
        const finish = () => { if (!done) { done = true; activeStreams--; } };
        res.on('close', () => { upstream.destroy(); finish(); });
        upstream.on('end', finish);
        upstream.on('error', () => { res.destroy(); finish(); });
        res.writeHead(upstream.statusCode, headers);
        if (req.method === 'HEAD') { upstream.resume(); finish(); return res.end(); }
        upstream.pipe(res);
    } catch (err) {
        console.error('[APK-DOWNLOAD]', pkg, err?.message || err);
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'download failed, try again' }));
        } else res.destroy();
    }
}


/* Allowlisted file proxy for catalog/official APKs (F-Droid, IzzyOnDroid and
   developers' own download servers) so those downloads also start in-site
   and are counted. GET /apk-file?package=<pkg>&url=<https url>
   Only exact allowlisted hosts are fetched, redirects included. */
const FILE_HOSTS = new Set([
    'f-droid.org', 'apt.izzysoft.de',
    'www.whatsapp.com', 'telegram.org', 'updates.signal.org', 'zoom.us',
    'download.viber.com', 'download.teamviewer.com', 'github.com',
    'objects.githubusercontent.com', 'release-assets.githubusercontent.com'
]);
function allowedFileUrl(raw) {
    try {
        const u = new URL(raw);
        return u.protocol === 'https:' && FILE_HOSTS.has(u.hostname) ? u : null;
    } catch (_) { return null; }
}
function fetchAllowed(target, rangeHeaders, redirects = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(target, {
            timeout: 30000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36',
                'Accept': '*/*', ...rangeHeaders
            }
        }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
                res.resume();
                const next = allowedFileUrl(new URL(res.headers.location, target).toString());
                if (!next) return reject(new Error('redirect host not allowlisted'));
                return resolve(fetchAllowed(next.toString(), rangeHeaders, redirects + 1));
            }
            resolve(res);
        });
        req.on('timeout', () => req.destroy(new Error('upstream timeout')));
        req.on('error', reject);
    });
}
async function handleApkFile(req, res, url) {
    const pkg = url.searchParams.get('package') || '';
    const target = allowedFileUrl(url.searchParams.get('url') || '');
    if (!/^[A-Za-z0-9_.]+$/.test(pkg) || !target) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'bad package or url' }));
    }
    if (rateLimited(req.socket.remoteAddress || '')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'too many requests' }));
    }
    if (activeStreams >= MAX_STREAMS) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' });
        return res.end(JSON.stringify({ error: 'busy, try again in a moment' }));
    }
    const rangeHeaders = {};
    if (req.headers.range) rangeHeaders.Range = req.headers.range;
    if (req.headers['if-range']) rangeHeaders['If-Range'] = req.headers['if-range'];
    try {
        const upstream = await fetchAllowed(target.toString(), rangeHeaders);
        if (![200, 206].includes(upstream.statusCode)) {
            upstream.resume();
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'download unavailable, try again' }));
        }
        const headers = {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Disposition': `attachment; filename="${pkg}.apk"`,
            'Cache-Control': 'no-store',
            'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
            'X-Content-Type-Options': 'nosniff'
        };
        for (const h of ['content-length', 'content-range', 'etag', 'last-modified']) {
            if (upstream.headers[h]) headers[h.replace(/(^|-)(\w)/g, (m, a, b) => a + b.toUpperCase())] = upstream.headers[h];
        }
        if (isDownloadStart(req)) recordDownload(pkg, req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        activeStreams++;
        let done = false;
        const finish = () => { if (!done) { done = true; activeStreams--; } };
        res.on('close', () => { upstream.destroy(); finish(); });
        upstream.on('end', finish);
        upstream.on('error', () => { res.destroy(); finish(); });
        res.writeHead(upstream.statusCode, headers);
        if (req.method === 'HEAD') { upstream.resume(); finish(); return res.end(); }
        upstream.pipe(res);
    } catch (err) {
        console.error('[APK-FILE]', pkg, err?.message || err);
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'download failed, try again' }));
        } else res.destroy();
    }
}

module.exports = { handleApkDownload, handleApkFile, resolvePackage, parseLatestIds, latestEntryIds };
