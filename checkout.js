// ANICADE Checkout MVP — payment instructions + merchant confirmation.
// NOT a licensed PSP: no money moves through this service. Customers pay the
// merchant's own mobile-money account; merchant confirms receipt.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'checkout-data.json');
let db = { merchants: {}, links: {}, payments: {} };
try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch {}
function save() { try { fs.writeFileSync(DATA, JSON.stringify(db)); } catch {} }
const id = (p) => p + crypto.randomBytes(9).toString('hex');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const NETWORKS = ['airtel', 'mtn', 'zamtel'];
const NAMES = { airtel: 'Airtel Money', mtn: 'MTN MoMo', zamtel: 'Zamtel Money' };

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}
function body(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const hits = new Map();
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000);
  a.push(now); hits.set(ip, a); return a.length > 60;
}
function merchant(req) {
  const key = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'];
  if (!key) return null;
  const h = hash(String(key));
  return Object.values(db.merchants).find(m => m.keyHash === h || m.testKeyHash === h) || null;
}
function slugify(name){return String(name||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'merchant'}
function uniqueSlug(name){const base=slugify(name);let slug=base,i=2;while(Object.values(db.merchants).some(m=>m.slug===slug))slug=base+'-'+(i++);return slug}
// Backfill slugs for merchants registered before fixed links existed.
let backfilled=false;
for(const m of Object.values(db.merchants)){if(!m.slug){m.slug=uniqueSlug(m.name);backfilled=true}}
if(backfilled)save();
// Seed ANICADE TECH so its fixed link survives Render free-tier redeploys
// (runtime data file is wiped). Owner re-registering with the same business
// name claims this merchant and sets fresh API keys; slug/link stay the same.
if(!Object.values(db.merchants).some(m=>m.slug==='anicade-tech')){
  const seed={id:id('m_'),slug:'anicade-tech',name:'ANICADE TECH',email:'tresforzulu@gmail.com',
    accounts:{airtel:{name:'Tresfor Zulu',number:'0777083995'}},
    keyHash:hash(crypto.randomBytes(24).toString('hex')),testKeyHash:hash(crypto.randomBytes(24).toString('hex')),
    webhookUrl:'',webhookSecret:crypto.randomBytes(24).toString('hex'),seeded:true,createdAt:new Date().toISOString()};
  db.merchants[seed.id]=seed;save();
}
function fixedUrl(m){return 'https://anicadetech.xyz/checkout/pay/'+m.slug}
function publicMerchant(m) {
  return { id: m.id, name: m.name, slug: m.slug, fixedUrl: fixedUrl(m), networks: Object.fromEntries(NETWORKS.filter(n => m.accounts[n]).map(n => [n, { label: NAMES[n], accountName: m.accounts[n].name, number: m.accounts[n].number }])) };
}
async function webhook(m, event, payment) {
  if (!m.webhookUrl) return;
  try {
    const u = new URL(m.webhookUrl);
    if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname)) return;
    const payload = JSON.stringify({ event, payment: pubPayment(payment), sentAt: new Date().toISOString() });
    const sig = crypto.createHmac('sha256', m.webhookSecret).update(payload).digest('hex');
    await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Anicade-Signature': sig }, body: payload, signal: AbortSignal.timeout(8000) });
  } catch {}
}
function pubPayment(p) {
  return { id: p.id, reference: p.reference, amount: p.amount, currency: 'ZMW', description: p.description, status: p.status, network: p.network, customer: p.customer, mode: p.mode, createdAt: p.createdAt, confirmedAt: p.confirmedAt || null };
}

async function handle(req, res, url) {
  if (!url.pathname.startsWith('/checkout-api/')) return false;
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key');
  if (limited(req.socket.remoteAddress || '?')) { json(res, 429, { error: 'Too many requests' }); return true; }
  const parts = url.pathname.split('/').filter(Boolean); // checkout-api, ...
  try {
    // POST /checkout-api/merchants  register
    if (req.method === 'POST' && parts[1] === 'merchants' && parts.length === 2) {
      const b = await body(req);
      const name = String(b.name || '').trim().slice(0, 80);
      const email = String(b.email || '').trim().slice(0, 120);
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { json(res, 400, { error: 'Business name and valid email required' }); return true; }
      const accounts = {};
      for (const n of NETWORKS) {
        const a = b.accounts && b.accounts[n];
        if (a && a.number) accounts[n] = { name: String(a.name || name).slice(0, 80), number: String(a.number).replace(/[^\d+]/g, '').slice(0, 15) };
      }
      if (!Object.keys(accounts).length) { json(res, 400, { error: 'Add at least one mobile-money account (Airtel, MTN or Zamtel)' }); return true; }
      const liveKey = 'ak_live_' + crypto.randomBytes(24).toString('hex');
      const claim = Object.values(db.merchants).find(x => x.seeded && x.slug === slugify(name));
      if (claim) {
        claim.name = name; claim.email = email; claim.accounts = accounts;
        claim.keyHash = hash(liveKey);
        const testKey2 = 'ak_test_' + crypto.randomBytes(24).toString('hex');
        claim.testKeyHash = hash(testKey2); delete claim.seeded; save();
        json(res, 201, { merchant: publicMerchant(claim), fixedUrl: fixedUrl(claim), apiKey: liveKey, testApiKey: testKey2, webhookSecret: claim.webhookSecret, note: 'Fixed link reclaimed. Save these keys now — they are shown once.' });
        return true;
      }
      const testKey = 'ak_test_' + crypto.randomBytes(24).toString('hex');
      const m = { id: id('m_'), slug: uniqueSlug(name), name, email, accounts, keyHash: hash(liveKey), testKeyHash: hash(testKey), webhookUrl: '', webhookSecret: crypto.randomBytes(24).toString('hex'), createdAt: new Date().toISOString() };
      db.merchants[m.id] = m; save();
      json(res, 201, { merchant: publicMerchant(m), fixedUrl: fixedUrl(m), apiKey: liveKey, testApiKey: testKey, webhookSecret: m.webhookSecret, note: 'Save these keys now — they are shown once.' });
      return true;
    }
    // Public fixed merchant link: GET /checkout-api/merchants/:slug, POST .../pay
    if (parts[1] === 'merchants' && parts[2] && parts.length >= 3) {
      const m = Object.values(db.merchants).find(x => x.slug === decodeURIComponent(parts[2]).toLowerCase());
      if (!m) { json(res, 404, { error: 'Merchant not found' }); return true; }
      if (req.method === 'GET' && parts.length === 3) {
        json(res, 200, { merchant: publicMerchant(m), fixed: true });
        return true;
      }
      if (req.method === 'POST' && parts[3] === 'pay') {
        const b = await body(req);
        const network = String(b.network || '');
        if (!m.accounts[network]) { json(res, 400, { error: 'Choose an available network' }); return true; }
        const amount = Math.round(Number(b.amount) * 100) / 100;
        if (!(amount > 0) || amount > 1000000) { json(res, 400, { error: 'Enter a valid amount in ZMW' }); return true; }
        const description = String(b.description || 'Payment to ' + m.name).slice(0, 140);
        const p = { id: id('pay_'), reference: 'ANC-' + crypto.randomBytes(4).toString('hex').toUpperCase(), merchantId: m.id, linkId: null, fixedLink: true, amount, description, network, customer: { name: String(b.name || '').slice(0, 80), phone: String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 15) }, customerReference: String(b.customerReference || '').slice(0, 60), status: 'awaiting_customer_payment', mode: 'live', createdAt: new Date().toISOString() };
        db.payments[p.id] = p; save();
        json(res, 201, { payment: pubPayment(p), instructions: `Send K${amount} to ${NAMES[network]} number ${m.accounts[network].number} (${m.accounts[network].name}). Use reference ${p.reference}. Then tap "I have paid" and enter your transaction ID.` });
        return true;
      }
    }
    // Public: GET /checkout-api/links/:id  and POST .../pay
    if (parts[1] === 'links' && parts[2]) {
      const link = db.links[parts[2]];
      if (!link || !link.active) { json(res, 404, { error: 'Payment link not found' }); return true; }
      const m = db.merchants[link.merchantId];
      if (req.method === 'GET' && parts.length === 3) {
        json(res, 200, { link: { id: link.id, amount: link.amount, currency: 'ZMW', description: link.description, mode: link.mode }, merchant: publicMerchant(m) });
        return true;
      }
      if (req.method === 'POST' && parts[3] === 'pay') {
        const b = await body(req);
        const network = String(b.network || '');
        if (!m.accounts[network]) { json(res, 400, { error: 'Choose an available network' }); return true; }
        const p = { id: id('pay_'), reference: 'ANC-' + crypto.randomBytes(4).toString('hex').toUpperCase(), merchantId: m.id, linkId: link.id, amount: link.amount, description: link.description, network, customer: { name: String(b.name || '').slice(0, 80), phone: String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 15) }, customerReference: String(b.customerReference || '').slice(0, 60), status: link.mode === 'test' ? 'sandbox_paid' : 'awaiting_customer_payment', mode: link.mode, createdAt: new Date().toISOString() };
        db.payments[p.id] = p; save();
        if (p.status === 'sandbox_paid') webhook(m, 'payment.sandbox_paid', p);
        json(res, 201, { payment: pubPayment(p), instructions: link.mode === 'test'
          ? 'SANDBOX: no real money moved. This simulates a completed payment for testing your integration.'
          : `Send K${link.amount} to ${NAMES[network]} number ${m.accounts[network].number} (${m.accounts[network].name}). Use reference ${p.reference}. Then tap "I have paid" and enter your transaction ID.` });
        return true;
      }
    }
    // Public: POST /checkout-api/payments/:id/paid  customer submits txn id
    if (req.method === 'POST' && parts[1] === 'payments' && parts[3] === 'paid') {
      const p = db.payments[parts[2]];
      if (!p) { json(res, 404, { error: 'Payment not found' }); return true; }
      if (p.status !== 'awaiting_customer_payment') { json(res, 409, { error: 'Payment already ' + p.status }); return true; }
      const b = await body(req);
      p.transactionId = String(b.transactionId || '').slice(0, 60);
      p.status = 'pending_merchant_confirmation'; save();
      webhook(db.merchants[p.merchantId], 'payment.pending_confirmation', p);
      json(res, 200, { payment: pubPayment(p), message: 'Thanks. The merchant will confirm receipt of your payment.' });
      return true;
    }
    if (req.method === 'GET' && parts[1] === 'payments' && parts[2] && parts.length === 3) {
      const p = db.payments[parts[2]];
      if (!p) { json(res, 404, { error: 'Payment not found' }); return true; }
      json(res, 200, { payment: pubPayment(p) }); return true;
    }
    // Merchant-authenticated below
    const m = merchant(req);
    if (!m) { json(res, 401, { error: 'Valid API key required (Authorization: Bearer ak_...)' }); return true; }
    const testMode = hash(String((req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'])) === m.testKeyHash;
    if (req.method === 'GET' && parts[1] === 'me') { json(res, 200, { merchant: publicMerchant(m), mode: testMode ? 'test' : 'live', webhookUrl: m.webhookUrl }); return true; }
    if (req.method === 'POST' && parts[1] === 'webhook') {
      const b = await body(req); const u = String(b.url || '');
      if (u && !/^https:\/\//.test(u)) { json(res, 400, { error: 'Webhook URL must be https' }); return true; }
      m.webhookUrl = u.slice(0, 300); save(); json(res, 200, { ok: true, webhookUrl: m.webhookUrl }); return true;
    }
    if (req.method === 'POST' && parts[1] === 'links' && parts.length === 2) {
      const b = await body(req);
      const amount = Math.round(Number(b.amount) * 100) / 100;
      if (!(amount > 0) || amount > 1000000) { json(res, 400, { error: 'Valid amount in ZMW required' }); return true; }
      const link = { id: id('lnk_'), merchantId: m.id, amount, description: String(b.description || 'Payment').slice(0, 140), mode: testMode ? 'test' : 'live', active: true, createdAt: new Date().toISOString() };
      db.links[link.id] = link; save();
      json(res, 201, { link, checkoutUrl: 'https://anicadetech.xyz/checkout/pay?id=' + link.id });
      return true;
    }
    if (req.method === 'GET' && parts[1] === 'links') {
      json(res, 200, { links: Object.values(db.links).filter(l => l.merchantId === m.id).map(l => ({ ...l, checkoutUrl: 'https://anicadetech.xyz/checkout/pay?id=' + l.id })) });
      return true;
    }
    if (req.method === 'GET' && parts[1] === 'payments') {
      json(res, 200, { payments: Object.values(db.payments).filter(p => p.merchantId === m.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100).map(p => ({ ...pubPayment(p), transactionId: p.transactionId || null })) });
      return true;
    }
    if (req.method === 'POST' && parts[1] === 'payments' && (parts[3] === 'confirm' || parts[3] === 'reject')) {
      const p = db.payments[parts[2]];
      if (!p || p.merchantId !== m.id) { json(res, 404, { error: 'Payment not found' }); return true; }
      if (!['pending_merchant_confirmation', 'awaiting_customer_payment'].includes(p.status)) { json(res, 409, { error: 'Payment already ' + p.status }); return true; }
      p.status = parts[3] === 'confirm' ? 'confirmed' : 'rejected';
      if (p.status === 'confirmed') p.confirmedAt = new Date().toISOString();
      save(); webhook(m, 'payment.' + p.status, p);
      json(res, 200, { payment: pubPayment(p) }); return true;
    }
    json(res, 404, { error: 'Not found' }); return true;
  } catch (e) { json(res, 400, { error: e.message || 'Bad request' }); return true; }
}
module.exports = { handle };
