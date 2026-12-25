/* TRESFOR-XD LINK — pairing site server (no framework, built-in http).
   POST /api/pair {number} -> {id, code}
   GET  /api/status/:id    -> {status: waiting|linked|failed, sessionId?} */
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

const PORT = process.env.PORT || 3000;
const sessions = new Map(); // id -> {status, sessionId, sock, dir, createdAt}
const pairAttempts = new Map(); // number -> [timestamps]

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
    const entry = { status: 'waiting', sessionId: null, sock, dir, createdAt: Date.now(), qr: null };
    sessions.set(id, entry);
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) entry.qr = qr;
        if (connection === 'open') {
            try {
                const creds = fs.readFileSync(path.join(dir, 'creds.json'));
                entry.sessionId = 'TRESFOR-XD:~' + creds.toString('base64');
                entry.status = 'linked';
                if (number) await sock.sendMessage(`${number}@s.whatsapp.net`, {
                    text: '✅ *TRESFOR-XD linked successfully!*\n\nYour SESSION_ID is shown on the linking site. Keep it private — never share it.\n\n> *© ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴛʀᴇꜱꜰᴏʀ-xᴅ*'
                }).catch(() => {});
            } catch (_) { entry.status = 'failed'; }
            setTimeout(() => cleanup(id), 5 * 60 * 1000).unref?.();
        } else if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code !== DisconnectReason.restartRequired && entry.status === 'waiting') {
                // Pairing sockets often close once before code entry; only
                // fail hard on logout.
                if (code === DisconnectReason.loggedOut) entry.status = 'failed';
            }
        }
    });
    if (wantQr) {
        for (let i = 0; i < 20 && !entry.qr; i++) {
            await new Promise((r) => setTimeout(r, 500));
        }
        if (!entry.qr) throw new Error('QR not ready');
        return { id, qr: entry.qr };
    }
    // Request pairing code once socket is ready.
    await new Promise((r) => setTimeout(r, 1500));
    const code = await sock.requestPairingCode(number);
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

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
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
        return json(res, 200, { status: entry.status, sessionId: entry.sessionId });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

server.listen(PORT, () => console.log(`TRESFOR-XD LINK running on port ${PORT}`));
