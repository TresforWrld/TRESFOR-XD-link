/* TRESFOR-XD LINK — pairing site server (no framework, built-in http).
   POST /api/pair {number} -> {id, code}
   POST /api/qr            -> {id, qr}
   GET  /api/status/:id    -> {status: waiting|linked|failed, sessionId?, qr?} */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    Browsers,
    DisconnectReason
} = require('@whiskeysockets/baileys');

const { handleApkDownload, handleApkFile } = require('./apk-resolver');
const { recordDownload, isDownloadStart, handleCounts } = require('./apk-counts');
const checkout = require('./checkout');
const telegramBot = require('./telegram-bot');
const telegramGuardian = require('./telegram-guardian');
const PORT = process.env.PORT || 3000;
const sessions = new Map();
const pairAttempts = new Map();

function rateLimited(number) {
    const now = Date.now();
    const list = (pairAttempts.get(number) || []).filter((t) => now - t < 10 * 60 * 1000);
    list.push(now);
    pairAttempts.set(number, list);
    return list.length > 3;
}

async function startPairing(number, wantQr = false) {
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(__dirname, 'sessions', id);
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
        status: 'waiting', sessionId: null, sock: null, dir,
        createdAt: Date.now(), qr: null, reconnects: 0, number
    };
    sessions.set(id, entry);

    const connect = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(dir);
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false
        });
        entry.sock = sock;
        sock.ev.on('creds.update', saveCreds);
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (qr) entry.qr = qr;
            if (connection === 'open') {
                // Give creds.update a moment to flush the final registered creds.
                await new Promise((r) => setTimeout(r, 1200));
                try {
                    const creds = fs.readFileSync(path.join(dir, 'creds.json'));
                    const parsed = JSON.parse(creds.toString('utf8'));
                    if (!parsed.registered && !parsed.account) throw new Error('creds not registered');
                    entry.sessionId = 'TRESFOR-XD:~' + creds.toString('base64');
                    entry.status = 'linked';
                    const target = number || String(parsed.me?.id || '').split(':')[0].split('@')[0];
                    if (target) await sock.sendMessage(`${target}@s.whatsapp.net`, {
                        text: '✅ *TRESFOR-XD linked successfully!*\n\nYour SESSION_ID is shown on the linking site. Keep it private — never share it.\n\n> *© ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴛʀᴇꜱꜰᴏʀ-xᴅ*'
                    }).catch(() => {});
                } catch (_) { entry.status = 'failed'; }
                setTimeout(() => cleanup(id), 5 * 60 * 1000).unref?.();
            } else if (connection === 'close') {
                const code = lastDisconnect?.error?.output?.statusCode;
                if (entry.status !== 'waiting') return;
                if (code === DisconnectReason.loggedOut) {
                    entry.status = 'failed';
                    return;
                }
                // CRITICAL: after the user enters the pair code / scans QR,
                // WhatsApp closes with restartRequired (515). We MUST
                // reconnect with the same auth dir to reach 'open' and
                // capture the registered creds.
                if (entry.reconnects < 5) {
                    entry.reconnects += 1;
                    setTimeout(() => { connect().catch(() => {}); }, 1500).unref?.();
                } else {
                    entry.status = 'failed';
                }
            }
        });
        return sock;
    };

    const sock = await connect();
    if (wantQr) {
        for (let i = 0; i < 30 && !entry.qr; i++) {
            await new Promise((r) => setTimeout(r, 500));
        }
        if (!entry.qr) throw new Error('QR not ready');
        return { id, qr: entry.qr };
    }
    await new Promise((r) => setTimeout(r, 1500));
    const code = await sock.requestPairingCode(number, 'TRESFOR2');
    return { id, code: code?.match(/.{1,4}/g)?.join('-') || code };
}

function cleanup(id) {
    const entry = sessions.get(id);
    if (!entry) return;
    try { entry.sock?.end?.(); } catch (_) {}
    try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch (_) {}
    sessions.delete(id);
}
setInterval(() => {
    for (const [id, e] of sessions) {
        if (Date.now() - e.createdAt > 15 * 60 * 1000) cleanup(id);
    }
}, 60 * 1000).unref?.();

function json(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

const apkCaches = {};
function loadApkB64(name) {
    const file = path.join(__dirname, name);
    const stat = fs.statSync(file);
    const cached = apkCaches[name];
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        const body = Buffer.from(fs.readFileSync(file, 'utf8'), 'base64');
        apkCaches[name] = {
            mtimeMs: stat.mtimeMs, size: stat.size, body,
            sha256: crypto.createHash('sha256').update(body).digest('hex')
        };
    }
    return apkCaches[name];
}
function loadAnicadeApk() { return loadApkB64('anicade-apk.b64'); }

const server = http.createServer(async (req, res) => {
    // Allow the Firebase-hosted mirror of the page to call this API.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-Range, Authorization, X-Api-Key');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Disposition, Accept-Ranges');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (req.method === 'GET' && (url.pathname === '/api' || url.pathname === '/api.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'public', 'api.html')));
    }
    if (req.method === 'POST' && url.pathname === '/api/pair') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
            try {
                const { number } = JSON.parse(body || '{}');
                const digits = String(number || '').replace(/\D/g, '');
                if (digits.length < 10 || digits.length > 15) {
                    return json(res, 400, { error: 'Enter your number with country code, e.g. 2607XXXXXXXX' });
                }
                if (rateLimited(digits)) {
                    return json(res, 429, { error: 'Too many attempts. Wait 10 minutes and try again.' });
                }
                const result = await startPairing(digits);
                json(res, 200, result);
            } catch (err) {
                console.error('[PAIR]', err?.message || err);
                json(res, 500, { error: 'Could not get a pairing code. Try again.' });
            }
        });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/api/qr') {
        try {
            const result = await startPairing('', true);
            return json(res, 200, result);
        } catch (err) {
            console.error('[QR]', err?.message || err);
            return json(res, 500, { error: 'Could not generate QR. Try again.' });
        }
    }
    const statusMatch = url.pathname.match(/^\/api\/status\/([a-f0-9]+)$/);
    if (req.method === 'GET' && statusMatch) {
        const entry = sessions.get(statusMatch[1]);
        if (!entry) return json(res, 404, { status: 'expired' });
        return json(res, 200, { status: entry.status, sessionId: entry.sessionId, qr: entry.qr });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/downloads/version.json') {
        const body = fs.readFileSync(path.join(__dirname, 'version.json'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Content-Length': body.length });
        return res.end(req.method === 'HEAD' ? undefined : body);
    }
    const ownMatch = url.pathname.match(/^\/downloads\/(anicade-runner|anicade-launcher|anipin|anicade-widgets|anicade-agent|anicade-animate)(?:-v[0-9][0-9A-Za-z._-]*)?\.apk$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && ownMatch) {
        const ownPkgs = {'anicade-runner':'xyz.anicade.runner','anicade-launcher':'xyz.anicade.launcher','anipin':'xyz.anicade.wallpapers','anicade-widgets':'xyz.anicade.widgets','anicade-agent':'xyz.anicade.agent','anicade-animate':'xyz.anicade.animate'};
        if (isDownloadStart(req)) recordDownload(ownPkgs[ownMatch[1]], req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        const apk = loadApkB64(ownMatch[1] + '-apk.b64');
        const etag = '"' + apk.sha256 + '"';
        const headers = {'Content-Type':'application/vnd.android.package-archive','Content-Disposition':`attachment; filename="${ownMatch[1]}.apk"`,'Cache-Control':'no-store','ETag':etag,'Accept-Ranges':'bytes'};
        const ifRange = (req.headers['if-range'] || '').replace(/^W\//, '').trim();
        const range = (!ifRange || ifRange === etag) ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') : null;
        if (range) {
            const start = parseInt(range[1], 10);
            if (start >= apk.body.length) { res.writeHead(416, {...headers,'Content-Range':`bytes */${apk.body.length}`}); return res.end(); }
            const end = range[2] ? Math.min(parseInt(range[2],10), apk.body.length-1) : apk.body.length-1;
            res.writeHead(206, {...headers,'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${apk.body.length}`});
            return res.end(req.method === 'HEAD' ? undefined : apk.body.subarray(start,end+1));
        }
        res.writeHead(200, {...headers,'Content-Length':apk.body.length});
        return res.end(req.method === 'HEAD' ? undefined : apk.body);
    }
    const storeMatch = url.pathname.match(/^\/downloads\/(anicade-store(?:-v[0-9][0-9A-Za-z._-]*)?\.apk)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && storeMatch) {
        // ANICADE Store (xyz.anicade.store) official APK, versioned URL per release.
        if (isDownloadStart(req)) recordDownload('xyz.anicade.store', req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        const apk = loadApkB64('anicade-store-apk.b64');
        const etag = '"' + apk.sha256 + '"';
        const headers = {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Disposition': `attachment; filename="${storeMatch[1]}"`,
            'Cache-Control': 'no-store',
            'ETag': etag,
            'Accept-Ranges': 'bytes'
        };
        const ifRange = (req.headers['if-range'] || '').replace(/^W\//, '').trim();
        const range = (!ifRange || ifRange === etag)
            ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') : null;
        if (range) {
            const start = parseInt(range[1], 10);
            if (start >= apk.body.length) {
                res.writeHead(416, { ...headers, 'Content-Range': `bytes */${apk.body.length}` });
                return res.end();
            }
            const end = range[2] ? Math.min(parseInt(range[2], 10), apk.body.length - 1) : apk.body.length - 1;
            res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${apk.body.length}` });
            return res.end(req.method === 'HEAD' ? undefined : apk.body.subarray(start, end + 1));
        }
        res.writeHead(200, { ...headers, 'Content-Length': apk.body.length });
        return res.end(req.method === 'HEAD' ? undefined : apk.body);
    }
    const apkMatch = url.pathname.match(/^\/downloads\/(anicade(?:-v[0-9][0-9A-Za-z._-]*)?\.apk)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && apkMatch) {
        // Versioned URL (/downloads/anicade-v2.0.9.apk) is unique per release
        // so no cache/resume from an older release can ever be reused; the
        // unversioned route stays for the Install page / APK store.
        if (isDownloadStart(req)) recordDownload('animeanicade.app', req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        const apk = loadAnicadeApk();
        const etag = '"' + apk.sha256 + '"';
        const headers = {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Disposition': `attachment; filename="${apkMatch[1]}"`,
            'Cache-Control': 'no-store',
            'ETag': etag,
            'Accept-Ranges': 'bytes'
        };
        // Honor If-Range: a resume whose validator no longer matches must
        // get the full current file (200), never a 206 splice of new bytes
        // onto an old partial download.
        const ifRange = (req.headers['if-range'] || '').replace(/^W\//, '').trim();
        const range = (!ifRange || ifRange === etag)
            ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') : null;
        if (range) {
            const start = parseInt(range[1], 10);
            if (start >= apk.body.length) {
                res.writeHead(416, { ...headers, 'Content-Range': `bytes */${apk.body.length}` });
                return res.end();
            }
            const end = range[2] ? Math.min(parseInt(range[2], 10), apk.body.length - 1) : apk.body.length - 1;
            res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${apk.body.length}` });
            return res.end(req.method === 'HEAD' ? undefined : apk.body.subarray(start, end + 1));
        }
        res.writeHead(200, { ...headers, 'Content-Length': apk.body.length });
        return res.end(req.method === 'HEAD' ? undefined : apk.body);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/downloads/version-windows.json') {
        const body = fs.readFileSync(path.join(__dirname, 'version-windows.json'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Content-Length': body.length });
        return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/downloads/anicade-windows.zip') {
        if (isDownloadStart(req)) recordDownload('animeanicade.app', req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        // Windows app ZIP is stored in this repo as base64 parts (anicade-windows.b64.partNN)
        // and streamed from here - never from Firebase hosting (bandwidth quota).
        const parts = fs.readdirSync(__dirname).filter((f) => /^anicade-windows\.b64\.part\d+$/.test(f)).sort();
        if (!parts.length) { res.writeHead(502, { 'Content-Type': 'text/plain' }); return res.end('Windows download temporarily unavailable'); }
        const zip = Buffer.concat(parts.map((f) => Buffer.from(fs.readFileSync(path.join(__dirname, f), 'utf8'), 'base64')));
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="anicade-windows.zip"', 'Content-Length': zip.length });
        return res.end(req.method === 'HEAD' ? undefined : zip);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/downloads/version-mac.json' || url.pathname === '/downloads/version-ios.json' || url.pathname === '/downloads/store-version.json')) {
        const body = fs.readFileSync(path.join(__dirname, url.pathname.split('/').pop()));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Content-Length': body.length });
        return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/downloads/anicade-mac.zip') {
        if (isDownloadStart(req)) recordDownload('animeanicade.app', req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        const zip = Buffer.from(fs.readFileSync(path.join(__dirname, 'anicade-mac.b64'), 'utf8'), 'base64');
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="anicade-mac.zip"', 'Content-Length': zip.length });
        return res.end(req.method === 'HEAD' ? undefined : zip);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/downloads/anicade-ios.mobileconfig') {
        if (isDownloadStart(req)) recordDownload('animeanicade.app', req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress);
        const body = fs.readFileSync(path.join(__dirname, 'anicade-ios.mobileconfig'));
        res.writeHead(200, { 'Content-Type': 'application/x-apple-aspen-config', 'Content-Disposition': 'attachment; filename="anicade-ios.mobileconfig"', 'Content-Length': body.length });
        return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/apk-download') {
        return handleApkDownload(req, res, url);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/apk-file') {
        return handleApkFile(req, res, url);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/apk-counts' || url.pathname === '/apk-counts/top')) {
        return handleCounts(req, res, url);
    }
    if (await telegramBot.handle(req, res, url)) return;
    if (await telegramGuardian.handle(req, res, url)) return;
    if (await checkout.handle(req, res, url)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

server.listen(PORT, () => console.log(`TRESFOR-XD LINK running on port ${PORT}`));
