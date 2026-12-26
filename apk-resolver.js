/* Fresh APK download resolver.
   GET /apk-download?package=<pkg>
   Resolves a fresh Uptodown signed file URL server-side at click time
   (stored dw.uptodown token URLs expire / are IP-bound and 404), then
   302-redirects straight to the file. No landing page, no ads.
   Falls back to APKPure's direct endpoint if Uptodown resolution fails. */
const https = require('https');
const crypto = require('crypto');
const sources = require('./apk-sources.json');

const UA = 'Dalvik/2.1.0 (Linux; U; Android 16; Pixel 8 Pro Build/BP4A.260205.001)';
const HMAC_KEY = process.env.UPTODOWN_HMAC_KEY || 'MDGMXUMdvHJBG/vjdFgmqX6LUdy7ecfwvYNd0gyfOCs=';
const CLIENT_VERSION = process.env.UPTODOWN_CLIENT_VERSION || '739';
// Keep-alive: the eAPI bearer token is bound to the egress IP that minted
// it, so auth + downloadUrl must reuse the same connection.
const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
const cache = new Map(); // pkg -> {url, at}
const hits = new Map(); // ip -> [timestamps]

function request(method, url, headers, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, headers, agent, timeout: 20000 }, (res) => {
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

async function uptodownFileUrl(entry) {
    let appId = entry.appId, fileId = entry.fileId;
    if (!appId || !fileId) {
        const page = await request('GET', entry.source, {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'
        });
        if (page.status !== 200) throw new Error('source page ' + page.status);
        const m = page.body.match(/data-app-id="(\d+)"\s+data-file-id="(\d+)"/)
            || page.body.match(/data-code="(\d+)"[^>]*data-file-id="(\d+)"/);
        if (!m) throw new Error('app/file id not found');
        [, appId, fileId] = m;
    }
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

async function resolvePackage(pkg) {
    const entry = sources[pkg];
    if (!entry) return null;
    const hit = cache.get(pkg);
    if (hit && Date.now() - hit.at < 90 * 1000) return hit.url;
    let url = null;
    if (entry.source) {
        try { url = await uptodownFileUrl(entry); }
        catch (err) { console.error('[APK-RESOLVE]', pkg, err?.message || err); url = null; }
    }
    if (!url) {
        const fmt = entry.format === 'XAPK' ? 'XAPK' : 'APK';
        url = `https://d.apkpure.com/b/${fmt}/${encodeURIComponent(pkg)}?version=latest`;
    }
    cache.set(pkg, { url, at: Date.now() });
    return url;
}

function rateLimited(ip) {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < 60 * 1000);
    list.push(now);
    hits.set(ip, list);
    return list.length > 30;
}

async function handleApkDownload(req, res, url) {
    const pkg = url.searchParams.get('package') || '';
    if (!/^[A-Za-z0-9_.]+$/.test(pkg) || !sources[pkg]) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unknown package' }));
    }
    if (rateLimited(req.socket.remoteAddress || '')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'too many requests' }));
    }
    try {
        const target = await resolvePackage(pkg);
        res.writeHead(302, { 'Location': target, 'Cache-Control': 'no-store' });
        res.end();
    } catch (err) {
        console.error('[APK-DOWNLOAD]', pkg, err?.message || err);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'download resolution failed, try again' }));
    }
}

module.exports = { handleApkDownload, resolvePackage };
