'use strict';
/* Diagramico server: serves the site (landing + editor), counts anonymous usage events and, when SHORTLINKS=on, runs a tiny short-link API.
   No dependencies. Short links store a copy of the diagram payload (the same compressed text that travels in a #d= link) under a
   random id, so  https://host/s/k7m3qa  opens the diagram without a long URL. Everything else (editing, saving, exporting) stays in the browser.

   Environment:
     PORT                 port to listen on (default 3000)
     SHORTLINKS           on|off  (default off: /api/short answers 404 and the editor hides the option)
     DATA_DIR             where shorts.json lives (default ./data). On Railway, mount a volume and point this at it, or links vanish on every deploy
     SHORT_ID_LEN         id length, 5-12 (default 6)
     SHORT_TTL_DAYS       a link expires this many days after its last use (default 90)
     SHORT_MAX_CHARS      largest accepted payload, in characters (default 120000)
     SHORT_MAX_ITEMS      most links stored (default 50000);  SHORT_MAX_BYTES  most payload bytes stored (default 50 MB)
     SHORT_RATE_WRITE     links one IP may create per hour (default 20);  SHORT_RATE_READ  lookups per IP per minute (default 240)
     STATS                on|off  (default off; on enables it: POST /api/event adds to daily totals in DATA_DIR/stats.json; no cookies, no ids, no IPs stored)
     STATS_KEY            secret (16+ characters) that opens GET /api/stats with "Authorization: Bearer <key>"; without it the totals cannot be read over HTTP
     STATS_KEEP_DAYS      days of totals kept (default 400);  STATS_RATE  events one IP may send per minute (default 60)
     TRUST_PROXY_HOPS     proxies in front of this server whose X-Forwarded-For entry can be trusted (default 1; 0 = use the socket address)
     OPENROUTER_API_KEY   turns on "Desenhar com IA": POST /api/ai/diagram sends the user's notes to OpenRouter and returns Diagramico AI text
                          (the editor then imports it like a pasted text). Without it the endpoint answers 404 and the editor hides the option
     AI_MODELS            comma-separated OpenRouter models, tried in order by OpenRouter itself (max 3; default: free models, see AI_DEFAULT_MODELS)
     AI_RATE              drawings one IP may ask for per hour (default 10);  AI_MAX_CHARS  longest notes accepted (default 4000)
     OPENROUTER_BASE      API base URL (default https://openrouter.ai/api/v1; the tests point it at a fake server)
     RAILWAY_GIT_COMMIT_SHA / GIT_COMMIT   set by Railway (or by hand) to show which version is live in /api/health */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const { cspFor } = require('./csp');
const { buildOffline } = require('../tools/build-offline');

const ROOT = path.resolve(__dirname, '..');
const int = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const CFG = {
  port: int(process.env.PORT, 0, 65535, 3000),
  shortOn: /^(1|on|true|yes)$/i.test(process.env.SHORTLINKS || ''),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
  idLen: int(process.env.SHORT_ID_LEN, 5, 12, 6),
  ttlDays: int(process.env.SHORT_TTL_DAYS, 1, 3650, 90),
  maxChars: int(process.env.SHORT_MAX_CHARS, 1000, 2000000, 120000),
  maxItems: int(process.env.SHORT_MAX_ITEMS, 1, 10000000, 50000),
  maxBytes: int(process.env.SHORT_MAX_BYTES, 1000, 2000000000, 50 * 1024 * 1024),
  rateWrite: int(process.env.SHORT_RATE_WRITE, 1, 100000, 20),
  rateRead: int(process.env.SHORT_RATE_READ, 1, 100000, 240),
  hops: int(process.env.TRUST_PROXY_HOPS, 0, 5, 1),
  statsOn: /^(1|on|true|yes)$/i.test(process.env.STATS || ''),
  statsKey: String(process.env.STATS_KEY || '').trim().length >= 16 ? String(process.env.STATS_KEY).trim() : '',
  statsKeep: int(process.env.STATS_KEEP_DAYS, 1, 3650, 400),
  rateEvent: int(process.env.STATS_RATE, 1, 100000, 60),
  aiKey: String(process.env.OPENROUTER_API_KEY || '').trim(),
  aiModels: String(process.env.AI_MODELS || '').split(',').map(m => m.trim()).filter(Boolean).slice(0, 3),
  aiRate: int(process.env.AI_RATE, 1, 100000, 10),
  aiMaxChars: int(process.env.AI_MAX_CHARS, 200, 20000, 4000),
  aiBase: String(process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
  commit: String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || '').trim().slice(0, 7),
};
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // 31 symbols: no 0 1 i l o, so ids survive being read aloud or retyped
const ID_RE = /^[2-9a-hj-km-np-z]{4,12}$/;
const DAY = 86400000;

/* ---------- short-link store: an in-memory map persisted to one JSON file ---------- */
const store = { items: new Map(), byHash: new Map(), bytes: 0, dirty: false, timer: null };
const file = () => path.join(CFG.dataDir, 'shorts.json');
const hash = d => crypto.createHash('sha256').update(d).digest('hex');
function loadStore(){
  if (!CFG.shortOn) return;
  try {
    const o = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const [id, it] of Object.entries(o.items || {})) if (ID_RE.test(id) && typeof it.d === 'string') addItem(id, it.d, it.c, it.a);
  } catch (e) { if (e.code !== 'ENOENT') console.error('could not read', file(), e.message); }
}
function addItem(id, d, c = Date.now(), a = c){ store.items.set(id, {d, c, a}); store.byHash.set(hash(d), id); store.bytes += d.length; }
function delItem(id){ const it = store.items.get(id); if (!it) return; store.items.delete(id); store.byHash.delete(hash(it.d)); store.bytes -= it.d.length; store.dirty = true; scheduleSave(); }
function scheduleSave(){ store.dirty = true; if (store.timer) return; store.timer = setTimeout(() => { store.timer = null; saveStore(); }, 400); store.timer.unref && store.timer.unref(); }
function saveStore(){
  if (!CFG.shortOn || !store.dirty) return; store.dirty = false;
  try {
    fs.mkdirSync(CFG.dataDir, { recursive: true });
    const o = { v: 1, items: Object.fromEntries(store.items) }, tmp = file() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(o)); fs.renameSync(tmp, file()); // atomic: a crash never leaves a half-written file
  } catch (e) { store.dirty = true; console.error('could not save', e.message); }
}
function expire(){
  const cut = Date.now() - CFG.ttlDays * DAY; let n = 0;
  for (const [id, it] of [...store.items]) if (it.a < cut){ delItem(id); n++; }
  if (n) console.log('expired', n, 'short links');
}
function newId(){ for (let tries = 0; tries < 50; tries++){ let id = ''; for (let i = 0; i < CFG.idLen; i++) id += ALPHABET[crypto.randomInt(ALPHABET.length)]; if (!store.items.has(id)) return id; } return null; }

/* The payload must really be a diagram (deflate-raw JSON with a nodes array), so the service cannot be used as a general paste bin. */
function validPayload(d){
  if (typeof d !== 'string' || d.length < 8 || d.length > CFG.maxChars || !/^[A-Za-z0-9_-]+$/.test(d)) return false;
  try {
    const raw = Buffer.from(d.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const o = JSON.parse(zlib.inflateRawSync(raw, { maxOutputLength: 8 * 1024 * 1024 }).toString('utf8'));
    return !!o && Array.isArray(o.nodes) && o.nodes.length <= 3000;
  } catch (e) { return false; }
}

/* ---------- anonymous usage counts ----------
   What is kept, per UTC day: how many times each event happened (n), how many different visitors sent it (u) and which sites visitors came from (r).
   A visitor is told apart only for the current day, by a hash of a random salt + IP + browser name. The salt is made each day and lives in memory only,
   so the hashes cannot be traced back or linked from one day to the next; neither the hash nor the IP is ever written to disk.
   A restart during the day forgets who was already seen, so that day's "u" can come out a little high. */
const EVENTS = new Set(['view', 'guide', 'app_open', 'first_diagram', 'export_ai', 'waitlist']);
const REF_RE = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/, DAY_RE = /^\d{4}-\d\d-\d\d$/, BOT_RE = /bot|crawl|spider|slurp|headless|preview|monitor|curl|wget|python|scrapy|lighthouse/i;
const stats = { days: {}, seen: new Set(), seenDay: '', salt: '', dirty: false, timer: null };
const statsFile = () => path.join(CFG.dataDir, 'stats.json');
const today = () => new Date().toISOString().slice(0, 10);
const cleanCounts = (o, ok) => { const out = {}; for (const [k, v] of Object.entries(o || {})) if (ok(k) && Number.isSafeInteger(v) && v > 0) out[k] = v; return out; };
function loadStats(){
  if (!CFG.statsOn) return;
  try {
    const o = JSON.parse(fs.readFileSync(statsFile(), 'utf8'));
    for (const [day, d] of Object.entries(o.days || {})) if (DAY_RE.test(day) && d) stats.days[day] = { n: cleanCounts(d.n, k => EVENTS.has(k)), u: cleanCounts(d.u, k => EVENTS.has(k)), r: cleanCounts(d.r, k => k === 'other' || REF_RE.test(k)) };
  } catch (e) { if (e.code !== 'ENOENT') console.error('could not read', statsFile(), e.message); }
}
function saveStats(){
  if (!CFG.statsOn || !stats.dirty) return; stats.dirty = false;
  try {
    fs.mkdirSync(CFG.dataDir, { recursive: true });
    const tmp = statsFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ v: 1, days: stats.days })); fs.renameSync(tmp, statsFile());
  } catch (e) { stats.dirty = true; console.error('could not save', e.message); }
}
function scheduleStats(){ stats.dirty = true; if (stats.timer) return; stats.timer = setTimeout(() => { stats.timer = null; saveStats(); }, 1000); stats.timer.unref && stats.timer.unref(); }
function pruneStats(){ const cut = new Date(Date.now() - CFG.statsKeep * DAY).toISOString().slice(0, 10); for (const day of Object.keys(stats.days)) if (day < cut){ delete stats.days[day]; scheduleStats(); } }
function countEvent(name, ref, ip, ua){
  const day = today();
  if (stats.seenDay !== day){ stats.seenDay = day; stats.seen.clear(); stats.salt = crypto.randomBytes(16).toString('hex'); }
  const d = stats.days[day] || (stats.days[day] = { n: {}, u: {}, r: {} });
  d.n[name] = (d.n[name] || 0) + 1;
  const who = name + ':' + hash(stats.salt + ip + '\n' + ua).slice(0, 16);
  if (!stats.seen.has(who) && stats.seen.size < 500000){ stats.seen.add(who); d.u[name] = (d.u[name] || 0) + 1; }
  if (ref && (name === 'view' || name === 'guide' || name === 'app_open')){ const k = Object.hasOwn(d.r, ref) || Object.keys(d.r).length < 200 ? ref : 'other'; d.r[k] = (d.r[k] || 0) + 1; }
  scheduleStats();
}
function statsReport(nDays){
  const cut = new Date(Date.now() - (nDays - 1) * DAY).toISOString().slice(0, 10), days = {}, total = { n: {}, uDaily: {}, r: {} };
  for (const day of Object.keys(stats.days).sort()) if (day >= cut){
    const d = days[day] = stats.days[day];
    for (const [k, v] of Object.entries(d.n)) total.n[k] = (total.n[k] || 0) + v;
    for (const [k, v] of Object.entries(d.u)) total.uDaily[k] = (total.uDaily[k] || 0) + v; // daily visitors added up: someone who comes on two days counts twice
    for (const [k, v] of Object.entries(d.r)) total.r[k] = (total.r[k] || 0) + v;
  }
  return { from: cut, to: today(), total, days };
}
const sameSecret = (a, b) => crypto.timingSafeEqual(Buffer.from(hash(a), 'hex'), Buffer.from(hash(b), 'hex'));

/* ---------- public counters shown on the landing page ----------
   Two numbers, kept in DATA_DIR/counters.json; nothing about the visitor is kept. GET /api/counters reads them.
   - opens: counted by the server itself when it serves /app/ as a top-level page whose Referer is this site's landing page. Not
     counted: the demo iframes (?embed=1, Sec-Fetch-Dest: iframe), other pages, bots, and more than 10 opens per IP per hour.
   - exports: the editor sends POST /api/exported, with no body, when a diagram is exported (image, AI text, Mermaid, JSON, share
     link, AI prompts). Accepted only without a body, from this site (Origin, Sec-Fetch-Site), from a browser (not a bot), and at
     most 20 per IP per hour. Anyone can still send it by hand, so the number can be pushed up, but only by 20 an hour per address. */
const counters = { opens: 0, exports: 0, timer: null };
const countersFile = () => path.join(CFG.dataDir, 'counters.json');
function loadCounters(){
  try { const o = JSON.parse(fs.readFileSync(countersFile(), 'utf8')); for (const k of ['opens', 'exports']) if (Number.isSafeInteger(o[k]) && o[k] > 0) counters[k] = o[k]; }
  catch (e) { if (e.code !== 'ENOENT') console.error('could not read', countersFile(), e.message); }
}
function saveCounters(){
  try { fs.mkdirSync(CFG.dataDir, { recursive: true }); const tmp = countersFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ opens: counters.opens, exports: counters.exports })); fs.renameSync(tmp, countersFile()); }
  catch (e) { console.error('could not save', e.message); }
}
function bump(k){
  counters[k]++;
  if (!counters.timer){ counters.timer = setTimeout(() => { counters.timer = null; saveCounters(); }, 1000); counters.timer.unref && counters.timer.unref(); }
}
const isBrowser = req => { const ua = String(req.headers['user-agent'] || ''); return !!ua && !BOT_RE.test(ua); };
function countOpen(req, url){
  if (url.searchParams.has('embed')) return;
  const dest = req.headers['sec-fetch-dest']; if (dest && dest !== 'document') return;
  if (!isBrowser(req)) return;
  let ref; try { ref = new URL(String(req.headers.referer || '')); } catch (e) { return; }
  if (ref.host !== String(req.headers.host || '') || (ref.pathname !== '/' && ref.pathname !== '/index.html')) return;
  if (limited('o:' + clientIp(req), 10, 3600000)) return;
  bump('opens');
}
/* POST /api/exported: answers 204 whenever the request is well formed (counted or not), so the editor never shows an error. */
function countExport(req){
  let origin; try { origin = new URL(String(req.headers.origin || '')); } catch (e) { return 'origin'; }
  if (origin.host !== String(req.headers.host || '')) return 'origin';
  const site = req.headers['sec-fetch-site']; if (site && site !== 'same-origin') return 'origin';
  if (isBrowser(req) && !limited('x:' + clientIp(req), 20, 3600000)) bump('exports');
  return '';
}

/* ---------- rate limits ---------- */
const buckets = new Map();
function limited(key, max, windowMs){
  const now = Date.now(); let b = buckets.get(key);
  if (!b || b.reset <= now){ b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  return ++b.n > max;
}
const sweepBuckets = () => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k); };
function clientIp(req){
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (CFG.hops && xff.length) return xff[Math.max(0, xff.length - CFG.hops)];
  return req.socket.remoteAddress || '?';
}

/* ---------- responses ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };
/* HTML pages get a Content-Security-Policy built from their own inline blocks (server/csp.js): scripts by hash, no 'unsafe-inline'.
   Cached per file and modification time, so an edited page gets new hashes on its next request. */
const cspCache = new Map();
function htmlCsp(file, urlPath, st){
  const k = file + ':' + st.mtimeMs + ':' + st.size;
  if (!cspCache.has(k)){ if (cspCache.size > 200) cspCache.clear(); cspCache.set(k, cspFor(urlPath, fs.readFileSync(file, 'utf8'))); }
  return cspCache.get(k);
}
function secHeaders(req, h = {}){
  const o = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...h };
  if (String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https') o['Strict-Transport-Security'] = 'max-age=31536000';
  return o;
}
function json(req, res, status, obj, extra = {}){
  const body = JSON.stringify(obj);
  res.writeHead(status, secHeaders(req, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...extra }));
  res.end(req.method === 'HEAD' ? undefined : body);
}
function readBody(req, max){
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max){ if (!chunks.over){ chunks.over = true; req.pause(); reject(Object.assign(new Error('too big'), { status: 413 })); } } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ---------- static files (only the site itself: landing, editor, assets) ---------- */
const PUBLIC_FILES = new Set(['/index.html', '/robots.txt', '/sitemap.xml']), PUBLIC_DIRS = ['/app/', '/assets/', '/guides/'];
function resolvePublic(urlPath){
  let p; try { p = decodeURIComponent(urlPath); } catch (e) { return null; }
  if (p === '/') p = '/index.html'; else if (p.endsWith('/')) p += 'index.html';
  if (p.includes('\0') || p.includes('\\') || p.split('/').some(s => s === '..' || s.startsWith('.'))) return null;
  if (!PUBLIC_FILES.has(p) && !PUBLIC_DIRS.some(d => p.startsWith(d))) return null;
  const f = path.join(ROOT, p); return f.startsWith(ROOT + path.sep) ? f : null;
}
const gz = new Map();
function serveStatic(req, res, urlPath){
  const f = resolvePublic(urlPath); if (!f) return notFound(req, res);
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) return notFound(req, res);
    const ext = path.extname(f).toLowerCase(), type = MIME[ext] || 'application/octet-stream', isHtml = ext === '.html';
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const h = { 'Content-Type': type, ETag: etag, 'Last-Modified': st.mtime.toUTCString(),
      'Cache-Control': ext === '.woff2' ? 'public, max-age=31536000, immutable' : (ext === '.gif' || ext === '.png') ? 'public, max-age=86400' : 'no-cache' };
    if (isHtml) h['Content-Security-Policy'] = htmlCsp(f, '/' + path.relative(ROOT, f).split(path.sep).join('/'), st);
    if (req.headers['if-none-match'] === etag){ res.writeHead(304, secHeaders(req, h)); return res.end(); }
    fs.readFile(f, (e, buf) => {
      if (e) return notFound(req, res);
      if (/\b(?:html|css|js|svg|json|txt|xml)\b/.test(ext.slice(1)) && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))){
        const k = f + st.mtimeMs; if (!gz.has(k)){ if (gz.size > 200) gz.clear(); gz.set(k, zlib.gzipSync(buf, { level: 6 })); }
        buf = gz.get(k); h['Content-Encoding'] = 'gzip'; h.Vary = 'Accept-Encoding';
      }
      h['Content-Length'] = buf.length; res.writeHead(200, secHeaders(req, h)); res.end(req.method === 'HEAD' ? undefined : buf);
    });
  });
}
/* ---------- offline edition: /download/diagramico-offline.html (+ .sha256.txt) ----------
   Built from the deployed source by tools/build-offline.js, so it always matches the live editor and is byte-for-byte what
   "npm run build:offline" produces at the same commit (anyone can rebuild it and compare the SHA-256). Built on first request and
   rebuilt if the editor's source file changes. Served as a download (attachment), never rendered on this origin. */
const OFFLINE_NAME = 'diagramico-offline.html', OFFLINE_SRC = [path.join(ROOT, 'app/index.html'), path.join(ROOT, 'assets/nimble/behaviors.js')];
let offline = null;
function offlineBuild(){
  const key = OFFLINE_SRC.map(f => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } }).join(':');
  if (!offline || offline.key !== key){
    const b = buildOffline({ commit: CFG.commit || undefined });
    offline = { key, html: Buffer.from(b.html, 'utf8'), sha256: b.sha256, gz: zlib.gzipSync(Buffer.from(b.html, 'utf8'), { level: 9 }) };
  }
  return offline;
}
function serveOffline(req, res, which){
  let o; try { o = offlineBuild(); } catch (e) { console.error('offline build failed:', e.message); return notFound(req, res); }
  const etag = `"${o.sha256.slice(0, 32)}${which}"`;
  const h = which === 'hash'
    ? { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag }
    : { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="${OFFLINE_NAME}"`, 'Cache-Control': 'no-cache', ETag: etag,
        'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Diagramico-SHA256': o.sha256 };
  if (req.headers['if-none-match'] === etag){ res.writeHead(304, secHeaders(req, h)); return res.end(); }
  let buf = which === 'hash' ? Buffer.from(`${o.sha256}  ${OFFLINE_NAME}\n`) : o.html;
  if (which === 'file' && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))){ buf = o.gz; h['Content-Encoding'] = 'gzip'; h.Vary = 'Accept-Encoding'; }
  h['Content-Length'] = buf.length; res.writeHead(200, secHeaders(req, h)); res.end(req.method === 'HEAD' ? undefined : buf);
}

function notFound(req, res){ res.writeHead(404, secHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })); res.end(req.method === 'HEAD' ? undefined : 'Not found'); }

/* ---------- "Desenhar com IA": notes in natural language -> Diagramico AI text, written by a model on OpenRouter ----------
   The server only relays: it keeps no notes and no answers. The editor imports the returned text with the same parser as
   "Importar texto", so a bad answer can never break a diagram: at worst the import says the format was not recognised. */
// Free models share a congested pool and the lineup rotates: OpenRouter tries them in order. Change with AI_MODELS (e.g. an anthropic/claude-… id).
const AI_DEFAULT_MODELS = ['z-ai/glm-5.2:free', 'minimax/minimax-m3:free', 'google/gemma-4-31b-it:free'];
const AI_SYSTEM = `You turn a user's notes about a process, user flow or piece of logic into a Diagramico diagram, written in "Diagramico AI text". Answer with that text only: no explanations, no markdown fences.

Format:
DIAGRAM: <short title>

LANES:            (optional; one per actor or system, only when the notes name two or more)
<CODE> = <name> (person|system|team|lane)

NODES:
<ID> <type>: <text>

FLOW:
<ID> > <ID> > <ID>
<ID> > <ID> [<label>]

NOTES:            (optional)
<ID>: <remark that is not a step>

Rules:
- Node types: start, end, wait, handoff, step, user_action, decision, screen, document, data. BPMN gateways: decision_exclusive (one path), decision_parallel (all paths), decision_inclusive (one or more), decision_complex.
- IDs: lane code + a number in left-to-right order (CL1, CL2, LO1...). Without lanes use N1, N2, N3... Lane codes are 2 capital letters.
- Every node is declared in NODES before it is used in FLOW. Every decision has 2 or more outgoing arrows, each with a [label] (e.g. [sim] / [não]).
- Flow operators: ">" directed, "<>" both ways, "-" link without direction, "~>" dashed (indirect, data access). Chain linear sequences on one line: A > B > C.
- Start with one start node and finish every path in an end node, unless the notes clearly describe something else (a state diagram, a screen map).
- Short texts (2 to 6 words), verb first for steps. " | " is a line break inside a text. **bold** and *italic* are allowed.
- Use only what the notes say or clearly imply; do not invent extra features. Write every text in the language of the notes.

Example:
DIAGRAM: Compra na loja online

LANES:
CL = Cliente (person)
LO = Loja online (system)

NODES:
CL1 start: Abre a app
CL2 user_action: Pesquisa produto
LO1 step: Mostra resultados
LO2 decision: Há stock?
CL3 user_action: Paga
LO3 step: Avisa quando houver
CL4 end: Encomenda feita
LO4 end: Pedido em espera

FLOW:
CL1 > CL2 > LO1 > LO2
LO2 > CL3 [sim]
LO2 > LO3 [não]
CL3 > CL4
LO3 > LO4

NOTES:
LO2: O stock é verificado em tempo real.`;

/* Keeps only the diagram text from a model answer: drops <think> blocks, markdown fences and chatter before the first section. */
function aiDiagramText(answer){
  let t = String(answer || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const fence = /```[a-z]*\s*\n([\s\S]*?)```/i.exec(t); if (fence) t = fence[1];
  const start = t.search(/^\s*(DIAGRAM|LANES|NODES)\s*:/im);
  return (start >= 0 ? t.slice(start) : t).trim();
}
async function aiDraw(notes){
  const r = await fetch(CFG.aiBase + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CFG.aiKey, 'HTTP-Referer': 'https://diagramico.monco.io', 'X-Title': 'Diagramico' },
    body: JSON.stringify({ models: CFG.aiModels.length ? CFG.aiModels : AI_DEFAULT_MODELS, max_tokens: 6000, temperature: 0.2,
      messages: [{ role: 'system', content: AI_SYSTEM }, { role: 'user', content: notes }] }),
    signal: AbortSignal.timeout(90000),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) return { status: r.status === 429 ? 429 : 502, error: r.status === 429 ? 'busy' : 'upstream', detail: body && body.error && body.error.message };
  const text = aiDiagramText(body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content);
  if (!/^\s*(DIAGRAM|NODES)\s*:/im.test(text)) return { status: 502, error: 'format' };
  return { status: 200, text, model: body.model || null };
}

/* ---------- routes ---------- */
async function handle(req, res){
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  const get = req.method === 'GET' || req.method === 'HEAD';

  if (p === '/api/health' && get) return json(req, res, 200, { ok: true, commit: CFG.commit || null, shortLinks: CFG.shortOn, ttlDays: CFG.ttlDays, idLen: CFG.idLen, stats: CFG.statsOn, ai: !!CFG.aiKey });

  if (p === '/api/event'){
    if (!CFG.statsOn) return json(req, res, 404, { error: 'disabled' });
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method' }, { Allow: 'POST' });
    const ip = clientIp(req);
    if (limited('e:' + ip, CFG.rateEvent, 60000)) return json(req, res, 429, { error: 'rate' }, { 'Retry-After': '60' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return json(req, res, 415, { error: 'type' }); // a page on another site cannot send JSON here without a CORS preflight, which is never granted
    let body; try { body = JSON.parse((await readBody(req, 400)).toString('utf8')); }
    catch (e) { if (e.status === 413){ res.on('finish', () => req.destroy()); return json(req, res, 413, { error: 'size' }, { Connection: 'close' }); } return json(req, res, 400, { error: 'json' }); }
    if (!body || !EVENTS.has(body.e)) return json(req, res, 400, { error: 'event' });
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    if (ua && !BOT_RE.test(ua)){
      let ref = typeof body.r === 'string' ? body.r.toLowerCase().replace(/^www\./, '') : '';
      if (ref.length > 80 || !REF_RE.test(ref) || ref === String(req.headers.host || '').toLowerCase().split(':')[0].replace(/^www\./, '')) ref = '';
      countEvent(body.e, ref, ip, ua);
    }
    res.writeHead(204, secHeaders(req, { 'Cache-Control': 'no-store' })); return res.end();
  }

  if (p === '/api/stats' && get){
    if (!CFG.statsOn || !CFG.statsKey) return json(req, res, 404, { error: 'disabled' });
    if (limited('s:' + clientIp(req), 30, 60000)) return json(req, res, 429, { error: 'rate' }, { 'Retry-After': '60' });
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    if (!m || !sameSecret(m[1].trim(), CFG.statsKey)) return json(req, res, 401, { error: 'key' }, { 'WWW-Authenticate': 'Bearer' });
    return json(req, res, 200, statsReport(int(url.searchParams.get('days'), 1, 3650, 30)));
  }

  if (p === '/api/ai/diagram'){
    if (!CFG.aiKey) return json(req, res, 404, { error: 'disabled' });
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method' }, { Allow: 'POST' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return json(req, res, 415, { error: 'type' });
    let body; try { body = JSON.parse((await readBody(req, CFG.aiMaxChars * 4 + 200)).toString('utf8')); }
    catch (e) { if (e.status === 413){ res.on('finish', () => req.destroy()); return json(req, res, 413, { error: 'size' }, { Connection: 'close' }); } return json(req, res, 400, { error: 'json' }); }
    const notes = body && typeof body.notes === 'string' ? body.notes.trim() : '';
    if (!notes) return json(req, res, 400, { error: 'empty' });
    if (notes.length > CFG.aiMaxChars) return json(req, res, 413, { error: 'size' });
    // counted only once the notes are valid: the limit is on calls to the model (each one spends the OpenRouter quota)
    if (limited('a:' + clientIp(req), CFG.aiRate, 3600000)) return json(req, res, 429, { error: 'rate' }, { 'Retry-After': '3600' });
    let r; try { r = await aiDraw(notes); } catch (e) { console.error('ai:', e.message); r = { status: 504, error: 'timeout' }; }
    if (r.detail) console.error('ai upstream:', r.detail);
    return r.status === 200 ? json(req, res, 200, { text: r.text, model: r.model }) : json(req, res, r.status, { error: r.error });
  }

  if (p === '/api/short'){
    if (!CFG.shortOn) return json(req, res, 404, { error: 'disabled' });
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method' }, { Allow: 'POST' });
    const ip = clientIp(req);
    if (limited('w:' + ip, CFG.rateWrite, 3600000)) return json(req, res, 429, { error: 'rate' }, { 'Retry-After': '3600' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return json(req, res, 415, { error: 'type' });
    let body; try { body = JSON.parse((await readBody(req, CFG.maxChars + 2000)).toString('utf8')); }
    catch (e) { if (e.status === 413){ res.on('finish', () => req.destroy()); return json(req, res, 413, { error: 'size' }, { Connection: 'close' }); } return json(req, res, 400, { error: 'json' }); }
    if (!validPayload(body && body.d)) return json(req, res, 400, { error: 'payload' });
    const h = hash(body.d), known = store.byHash.get(h);
    if (known && store.items.has(known)){ const it = store.items.get(known); it.a = Date.now(); scheduleSave(); return json(req, res, 200, { id: known, ttlDays: CFG.ttlDays }); }
    if (store.items.size >= CFG.maxItems || store.bytes + body.d.length > CFG.maxBytes){ expire(); if (store.items.size >= CFG.maxItems || store.bytes + body.d.length > CFG.maxBytes) return json(req, res, 507, { error: 'full' }); }
    const id = newId(); if (!id) return json(req, res, 503, { error: 'id' });
    addItem(id, body.d); scheduleSave(); return json(req, res, 201, { id, ttlDays: CFG.ttlDays });
  }

  let m = /^\/api\/short\/([^/]+)$/.exec(p);
  if (m){
    if (!CFG.shortOn) return json(req, res, 404, { error: 'disabled' });
    if (!get) return json(req, res, 405, { error: 'method' }, { Allow: 'GET' });
    if (limited('r:' + clientIp(req), CFG.rateRead, 60000)) return json(req, res, 429, { error: 'rate' }, { 'Retry-After': '60' });
    const it = ID_RE.test(m[1]) ? store.items.get(m[1]) : null;
    if (!it) return json(req, res, 404, { error: 'gone' });
    if (it.a < Date.now() - CFG.ttlDays * DAY){ delItem(m[1]); return json(req, res, 404, { error: 'gone' }); }
    it.a = Date.now(); scheduleSave(); return json(req, res, 200, { d: it.d });
  }

  m = /^\/s\/([^/]+)$/.exec(p);
  if (m && get){
    if (!CFG.shortOn || !ID_RE.test(m[1])) return notFound(req, res);
    res.writeHead(302, secHeaders(req, { Location: '/app/#s=' + m[1], 'Cache-Control': 'no-store' })); return res.end();
  }

  if (p === '/app' && get){ res.writeHead(301, secHeaders(req, { Location: '/app/' + url.search })); return res.end(); }
  if (p === '/app/' && req.method === 'GET') countOpen(req, url);
  if (p === '/api/counters' && get) return json(req, res, 200, { opens: counters.opens, exports: counters.exports });
  if (p === '/api/exported'){
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method' }, { Allow: 'POST' });
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0){ res.on('finish', () => req.destroy()); return json(req, res, 413, { error: 'size' }, { Connection: 'close' }); }
    const err = countExport(req); if (err) return json(req, res, 403, { error: err });
    res.writeHead(204, secHeaders(req, { 'Cache-Control': 'no-store' })); return res.end();
  }
  if (p.startsWith('/api/')) return json(req, res, 404, { error: 'not found' });
  if (!get) { res.writeHead(405, secHeaders(req, { Allow: 'GET, HEAD' })); return res.end(); }
  if (p === '/download/' + OFFLINE_NAME) return serveOffline(req, res, 'file');
  if (p === '/download/' + OFFLINE_NAME + '.sha256.txt') return serveOffline(req, res, 'hash');
  return serveStatic(req, res, p);
}

function createServer(){
  const srv = http.createServer((req, res) => { handle(req, res).catch(e => { console.error(e); if (!res.headersSent) json(req, res, 500, { error: 'server' }); else res.end(); }); });
  srv.requestTimeout = 20000; srv.headersTimeout = 10000;
  return srv;
}

if (require.main === module){
  loadStore(); expire(); loadStats(); pruneStats(); loadCounters();
  const srv = createServer();
  srv.listen(CFG.port, () => console.log(`diagramico${CFG.commit ? ' ' + CFG.commit : ''} listening on ${srv.address().port}; short links ${CFG.shortOn ? 'on (' + store.items.size + ' stored, data in ' + CFG.dataDir + ')' : 'off'}; AI drawing ${CFG.aiKey ? 'on' : 'off'}; usage counts ${CFG.statsOn ? 'on' + (CFG.statsKey ? '' : ' (set STATS_KEY to read them at /api/stats)') : 'off'}`));
  setInterval(() => { sweepBuckets(); expire(); pruneStats(); }, 3600000).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { saveStore(); saveStats(); if (counters.timer) saveCounters(); process.exit(0); });
}
module.exports = { aiDiagramText, createServer, loadStore, saveStore, store, loadStats, saveStats, stats, loadCounters, counters, CFG };
