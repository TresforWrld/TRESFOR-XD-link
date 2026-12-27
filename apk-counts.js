/* APK download counters.
   Honest counts of downloads started through the ANICADE APK store proxy.
   Storage: in-memory + a JSON file next to this module. Render's free tier
   filesystem is ephemeral, so counts survive sleep/wake of the same instance
   but reset on redeploy/restart — there is no free persistent store wired up
   (Firestore rules on anicadetech-1 deny unauthenticated access, verified
   2026-12-27, and weakening them for counters was not acceptable).
   Data model per package:
     { total, weeks: {"2026-W52": n}, months: {"2026-12": n}, lastAt }
   Old buckets are pruned (keep 14 weeks / 14 months).
   GET /apk-counts            -> {generatedAt, week, month, counts:{pkg:{total,week,month}}}
   GET /apk-counts/top?period=week|month|total&limit=10 -> {period, bucket, top:[{package,count,total}]} */
const fs = require('fs');
const path = require('path');

const FILE = process.env.APK_COUNTS_FILE || path.join(__dirname, 'apk-counts.json');
const PKG_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
let data = { packages: {} };
try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (parsed && parsed.packages) data = parsed;
} catch (_) { /* first run */ }

let saveTimer = null;
function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
            const tmp = FILE + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(data));
            fs.renameSync(tmp, FILE);
        } catch (err) { console.error('[APK-COUNTS] save failed', err?.message || err); }
    }, 250);
}

function isoWeekKey(d = new Date()) {
    const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const day = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
    return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function monthKey(d = new Date()) {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function prune(buckets, keep) {
    const keys = Object.keys(buckets).sort();
    while (keys.length > keep) delete buckets[keys.shift()];
}

/* Dedupe: same IP + package inside 60s counts once (range resumes, double
   taps and browser retries must not inflate the count). */
const recent = new Map();
function recordDownload(pkg, ip) {
    if (!PKG_RE.test(pkg || '')) return false;
    const now = Date.now();
    const dedupeKey = `${ip || ''}|${pkg}`;
    if (now - (recent.get(dedupeKey) || 0) < 60 * 1000) return false;
    recent.set(dedupeKey, now);
    if (recent.size > 5000) {
        for (const [k, t] of recent) if (now - t > 60 * 1000) recent.delete(k);
    }
    const entry = data.packages[pkg] || (data.packages[pkg] = { total: 0, weeks: {}, months: {}, lastAt: 0 });
    entry.total += 1;
    const wk = isoWeekKey(); entry.weeks[wk] = (entry.weeks[wk] || 0) + 1; prune(entry.weeks, 14);
    const mk = monthKey(); entry.months[mk] = (entry.months[mk] || 0) + 1; prune(entry.months, 14);
    entry.lastAt = now;
    save();
    return true;
}

/* Count only a fresh download start: GET with no Range, or Range from byte 0. */
function isDownloadStart(req) {
    if (req.method !== 'GET') return false;
    const range = req.headers.range;
    if (!range) return true;
    return /^bytes=0-/.test(range.trim());
}

function countsPayload() {
    const wk = isoWeekKey(), mk = monthKey();
    const counts = {};
    for (const [pkg, e] of Object.entries(data.packages)) {
        counts[pkg] = { total: e.total, week: e.weeks[wk] || 0, month: e.months[mk] || 0 };
    }
    return { generatedAt: new Date().toISOString(), week: wk, month: mk, counts };
}

function topPayload(period, limit) {
    const wk = isoWeekKey(), mk = monthKey();
    const bucket = period === 'week' ? wk : period === 'month' ? mk : 'total';
    const top = Object.entries(data.packages)
        .map(([pkg, e]) => ({
            package: pkg,
            count: period === 'week' ? (e.weeks[wk] || 0) : period === 'month' ? (e.months[mk] || 0) : e.total,
            total: e.total
        }))
        .filter((x) => x.count > 0)
        .sort((a, b) => b.count - a.count || b.total - a.total)
        .slice(0, limit);
    return { period, bucket, top };
}

function handleCounts(req, res, url) {
    let payload;
    if (url.pathname === '/apk-counts/top') {
        const period = ['week', 'month', 'total'].includes(url.searchParams.get('period'))
            ? url.searchParams.get('period') : 'week';
        const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 10));
        payload = topPayload(period, limit);
    } else {
        payload = countsPayload();
    }
    const body = JSON.stringify(payload);
    res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=30',
        'Content-Length': Buffer.byteLength(body)
    });
    return res.end(req.method === 'HEAD' ? undefined : body);
}

module.exports = { recordDownload, isDownloadStart, handleCounts, countsPayload, topPayload, isoWeekKey, monthKey };
