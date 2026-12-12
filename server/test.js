'use strict';
// Run with:  npm test   (node --test server/). Starts the real server as a child process on a random port, with a throw-away data dir.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');

const SERVER = path.join(__dirname, 'server.js');
function start(env = {}){
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: '0', SHORTLINKS: '', TRUST_PROXY_HOPS: '0', ...env } });
    let out = ''; const t = setTimeout(() => { child.kill(); reject(new Error('server did not start: ' + out)); }, 8000);
    child.stdout.on('data', d => { out += d; const m = /listening on (\d+)/.exec(out); if (m){ clearTimeout(t); resolve({ base: 'http://127.0.0.1:' + m[1], stop: () => new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); }) }); } });
    child.stderr.on('data', d => { out += d; });
    child.on('error', reject);
  });
}
const payload = (o = { nodes: [{ id: '0', type: 'step', x: 0, y: 0, text: 'Olá' }], edges: [] }) => zlib.deflateRawSync(Buffer.from(JSON.stringify(o))).toString('base64url');
const post = (base, body, headers = { 'Content-Type': 'application/json' }) => fetch(base + '/api/short', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'diagramico-test-'));

test('static site: only the landing, the editor and assets are served, with security headers', async () => {
  const s = await start();
  try {
    let r = await fetch(s.base + '/'); assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(s.base + '/app/')).status, 200);
    assert.equal((await fetch(s.base + '/assets/fonts/inter.css')).status, 200);
    for (const f of ['tokens.css', 'components.css']) assert.equal((await fetch(s.base + '/assets/nimble/' + f)).status, 200, f);
    assert.equal((await fetch(s.base + '/product-page.css')).status, 404);
    r = await fetch(s.base + '/app', { redirect: 'manual' }); assert.equal(r.status, 301);
    assert.equal((await fetch(s.base + '/', { method: 'HEAD' })).status, 200);
    for (const p of ['/README.md', '/docs/ARQUITETURA.md', '/server/server.js', '/package.json', '/.git/config', '/private/AUTORIA.md', '/app/../README.md', '/%2e%2e/README.md', '/assets/%2e%2e/README.md', '/app/..%2fREADME.md', '/tools/record-flow-gif.js'])
      assert.equal((await fetch(s.base + p)).status, 404, p);
    assert.equal((await fetch(s.base + '/', { method: 'POST' })).status, 405);
  } finally { await s.stop(); }
});

test('health reports which commit is live', async () => {
  const s = await start({ RAILWAY_GIT_COMMIT_SHA: '', GIT_COMMIT: 'abc1234def5678' });
  try {
    const h = await (await fetch(s.base + '/api/health')).json();
    assert.equal(h.commit, 'abc1234');
  } finally { await s.stop(); }
});

test('short links are off by default', async () => {
  const s = await start();
  try {
    const h = await (await fetch(s.base + '/api/health')).json(); assert.equal(h.shortLinks, false);
    assert.equal((await post(s.base, { d: payload() })).status, 404);
    assert.equal((await fetch(s.base + '/api/short/abc234')).status, 404);
    assert.equal((await fetch(s.base + '/s/abc234', { redirect: 'manual' })).status, 404);
  } finally { await s.stop(); }
});

test('short links: create, dedupe, open, redirect and validation', async () => {
  const dir = tmp(), s = await start({ SHORTLINKS: 'on', DATA_DIR: dir });
  try {
    const h = await (await fetch(s.base + '/api/health')).json(); assert.equal(h.shortLinks, true); assert.equal(h.idLen, 6);
    const d = payload();
    let r = await post(s.base, { d }); assert.equal(r.status, 201);
    const { id } = await r.json(); assert.match(id, /^[2-9a-hj-km-np-z]{6}$/);
    r = await post(s.base, { d }); assert.equal(r.status, 200); assert.equal((await r.json()).id, id); // same diagram, same link
    r = await fetch(s.base + '/api/short/' + id); assert.equal(r.status, 200); assert.equal((await r.json()).d, d);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    r = await fetch(s.base + '/s/' + id, { redirect: 'manual' }); assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/app/#s=' + id);
    assert.equal((await fetch(s.base + '/api/short/zzzzzz')).status, 404);
    assert.equal((await fetch(s.base + '/api/short/..%2f..%2fetc')).status, 404);
    assert.equal((await fetch(s.base + '/s/' + 'a'.repeat(40), { redirect: 'manual' })).status, 404);
    // anything that is not a real diagram payload is refused: junk, valid base64 that is not deflate, JSON without nodes, bad characters, wrong content type
    for (const bad of ['', 'abc', 'AAAAAAAAAAAAAAAAAAAA', payload({ hello: 1 }), payload({ nodes: 'x' }), 'ab cd/ef+gh=', 'x'.repeat(100000)])
      assert.equal((await post(s.base, { d: bad })).status, 400, 'payload ' + bad.slice(0, 20));
    assert.equal((await post(s.base, '{not json')).status, 400);
    assert.equal((await post(s.base, { d: 'x'.repeat(200000) })).status, 413); // body larger than the cap is cut off, not buffered
    assert.equal((await post(s.base, { d }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await fetch(s.base + '/api/short', { method: 'GET' })).status, 405);
    // a "zip bomb": 40 MB of zeros that deflate to a few KB must not be inflated
    const bomb = zlib.deflateRawSync(Buffer.alloc(40 * 1024 * 1024, 0)).toString('base64url'); assert.ok(bomb.length < 120000);
    assert.equal((await post(s.base, { d: bomb })).status, 400);
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('short links survive a restart and expire after the TTL', async () => {
  const dir = tmp(); let s = await start({ SHORTLINKS: 'on', DATA_DIR: dir });
  let id;
  try { id = (await (await post(s.base, { d: payload() })).json()).id; await new Promise(r => setTimeout(r, 900)); } finally { await s.stop(); } // the store is written 0.4 s after a change (Windows cannot deliver SIGTERM, so do not rely on the exit flush)
  assert.ok(fs.existsSync(path.join(dir, 'shorts.json')));
  s = await start({ SHORTLINKS: 'on', DATA_DIR: dir });
  try { assert.equal((await fetch(s.base + '/api/short/' + id)).status, 200); } finally { await s.stop(); }
  // age the link past the TTL on disk, then restart: it is gone
  const f = path.join(dir, 'shorts.json'), o = JSON.parse(fs.readFileSync(f, 'utf8')); o.items[id].a = Date.now() - 100 * 86400000; fs.writeFileSync(f, JSON.stringify(o));
  s = await start({ SHORTLINKS: 'on', DATA_DIR: dir, SHORT_TTL_DAYS: '90' });
  try { assert.equal((await fetch(s.base + '/api/short/' + id)).status, 404); } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('short links: write and read rate limits, and storage caps', async () => {
  const dir = tmp(), s = await start({ SHORTLINKS: 'on', DATA_DIR: dir, SHORT_RATE_WRITE: '3', SHORT_RATE_READ: '5', SHORT_MAX_ITEMS: '2' });
  try {
    const mk = i => payload({ nodes: [{ id: '0', type: 'step', x: i, y: 0, text: 't' + i }], edges: [] });
    assert.equal((await post(s.base, { d: mk(1) })).status, 201);
    assert.equal((await post(s.base, { d: mk(2) })).status, 201);
    assert.equal((await post(s.base, { d: mk(3) })).status, 507); // store full (2 items)
    assert.equal((await post(s.base, { d: mk(4) })).status, 429); // 4th write in the hour
    const codes = []; for (let i = 0; i < 7; i++) codes.push((await fetch(s.base + '/api/short/zzzzzz')).status);
    assert.deepEqual(codes, [404, 404, 404, 404, 404, 429, 429]);
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const ev = (base, body, headers = {}) => fetch(base + '/api/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Test', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const KEY_OK = 'a-long-test-key-0123456789';

test('robots.txt and sitemap.xml are served', async () => {
  const s = await start({});
  try {
    let r = await fetch(s.base + '/robots.txt'); assert.equal(r.status, 200); assert.match(await r.text(), /Sitemap: https:\/\//);
    for (const p of ['/guides/pt/', '/guides/en/', '/guides/guides.css', '/guides/en/expense-approval-flowchart/', '/guides/pt/fluxograma-ticket-suporte/']) assert.equal((await fetch(s.base + p)).status, 200, p);
    assert.equal((await fetch(s.base + '/guides/../README.md')).status, 404);
    r = await fetch(s.base + '/sitemap.xml'); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /xml/); assert.match(await r.text(), /<urlset/);
    assert.equal((await (await fetch(s.base + '/api/health')).json()).stats, false);
    assert.equal((await ev(s.base, { e: 'view' })).status, 404); // STATS is off by default
  } finally { await s.stop(); }
});

test('usage counts: events, daily visitors, referrers, and what is refused', async () => {
  const dir = tmp(), s = await start({ STATS: 'on', DATA_DIR: dir, STATS_KEY: KEY_OK });
  try {
    assert.equal((await (await fetch(s.base + '/api/health')).json()).stats, true);
    assert.equal((await ev(s.base, { e: 'view', r: 'www.Example.com' })).status, 204);
    assert.equal((await ev(s.base, { e: 'view', r: 'example.com' })).status, 204);                          // same visitor again
    assert.equal((await ev(s.base, { e: 'view', r: 'news.site.org' }, { 'User-Agent': 'Mozilla/5.0 Other' })).status, 204); // another visitor
    assert.equal((await ev(s.base, { e: 'view', r: '127.0.0.1' })).status, 204);                             // our own host is not a referrer
    assert.equal((await ev(s.base, { e: 'view', r: '<script>alert(1)</script>' })).status, 204);             // counted, referrer dropped
    assert.equal((await ev(s.base, { e: 'export_ai', r: 'example.com' })).status, 204);                      // referrers only kept for view and app_open
    assert.equal((await ev(s.base, { e: 'view' }, { 'User-Agent': 'Googlebot/2.1' })).status, 204);          // bots are answered but not counted
    // refused: unknown events, junk, oversized bodies, wrong content type, wrong method
    assert.equal((await ev(s.base, { e: 'purchase' })).status, 400);
    assert.equal((await ev(s.base, { e: 'guide' }, { 'User-Agent': 'Googlebot/2.1' })).status, 204); // a known event, accepted (and, being a bot, not counted)
    assert.equal((await ev(s.base, { e: '__proto__' })).status, 400);
    assert.equal((await ev(s.base, '{not json')).status, 400);
    assert.equal((await ev(s.base, { e: 'view', r: 'x'.repeat(5000) })).status, 413);
    assert.equal((await ev(s.base, { e: 'view' }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await fetch(s.base + '/api/event')).status, 405);
    // reading needs the key
    assert.equal((await fetch(s.base + '/api/stats')).status, 401);
    assert.equal((await fetch(s.base + '/api/stats', { headers: { Authorization: 'Bearer wrong-key-wrong-key-wrong' } })).status, 401);
    const r = await fetch(s.base + '/api/stats?days=7', { headers: { Authorization: 'Bearer ' + KEY_OK } }); assert.equal(r.status, 200);
    const o = await r.json(), day = new Date().toISOString().slice(0, 10);
    assert.deepEqual(o.days[day], { n: { view: 5, export_ai: 1 }, u: { view: 2, export_ai: 1 }, r: { 'example.com': 2, 'news.site.org': 1 } });
    assert.deepEqual(o.total.n, { view: 5, export_ai: 1 }); assert.deepEqual(o.total.uDaily, { view: 2, export_ai: 1 });
    // what reaches the disk: totals only, nothing that identifies a visitor
    await new Promise(r => setTimeout(r, 1600));
    const disk = fs.readFileSync(path.join(dir, 'stats.json'), 'utf8');
    assert.deepEqual(JSON.parse(disk).days[day].n, { view: 5, export_ai: 1 });
    assert.doesNotMatch(disk, /127\.0\.0\.1|Mozilla|script/);
  } finally { await s.stop(); }
  // totals survive a restart; without a key they cannot be read over HTTP
  const s2 = await start({ STATS: 'on', DATA_DIR: dir, STATS_KEY: 'short' });
  try { assert.equal((await fetch(s2.base + '/api/stats', { headers: { Authorization: 'Bearer short' } })).status, 404); } finally { await s2.stop(); }
  const s3 = await start({ STATS: 'on', DATA_DIR: dir, STATS_KEY: KEY_OK });
  try {
    const o = await (await fetch(s3.base + '/api/stats', { headers: { Authorization: 'Bearer ' + KEY_OK } })).json();
    assert.equal(o.total.n.view, 5);
  } finally { await s3.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('counters: editor opened from the landing page, read-only API, kept across restarts', async () => {
  const dir = tmp(), s = await start({ DATA_DIR: dir });
  const open = (base, headers = {}, q = '') => fetch(base + '/app/' + q, { headers: { 'User-Agent': 'Mozilla/5.0 Test', 'Sec-Fetch-Dest': 'document', Referer: base + '/', ...headers } });
  const n = async base => (await (await fetch(base + '/api/counters')).json()).opens;
  try {
    assert.equal(await n(s.base), 0);
    assert.equal((await open(s.base)).status, 200);                                         // counted
    await open(s.base, { Referer: s.base + '/index.html' });                                 // counted
    await open(s.base, {}, '?embed=1&lang=pt');                                              // the demo iframe: not counted
    await open(s.base, { 'Sec-Fetch-Dest': 'iframe' });                                      // not counted
    await open(s.base, { Referer: s.base + '/guides/en/' });                                 // another page: not counted
    await open(s.base, { Referer: 'https://elsewhere.example/' });                           // another site: not counted
    await open(s.base, { 'User-Agent': 'Googlebot/2.1' });                                   // bot: not counted
    await fetch(s.base + '/app/', { method: 'HEAD', headers: { 'User-Agent': 'Mozilla/5.0 Test', Referer: s.base + '/' } }); // HEAD: not counted
    assert.equal(await n(s.base), 2);
    for (let i = 0; i < 15; i++) await open(s.base);                                         // at most 10 per IP per hour
    const r = await fetch(s.base + '/api/counters'); assert.deepEqual(await r.json(), { opens: 10, exports: 0 });
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(s.base + '/api/counters', { method: 'POST' })).status, 404);  // read-only: nothing to write to
    await new Promise(r => setTimeout(r, 1600));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'counters.json'), 'utf8')), { opens: 10, exports: 0 }); // only the numbers reach the disk
  } finally { await s.stop(); }
  const s2 = await start({ DATA_DIR: dir });
  try { assert.equal(await n(s2.base), 10); } finally { await s2.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('counters: exports, sent with no body from this site only, at most 20 per IP per hour, kept across restarts', async () => {
  const dir = tmp(), s = await start({ DATA_DIR: dir });
  const exp = (base, headers = {}, body) => fetch(base + '/api/exported', { method: 'POST', body, headers: { 'User-Agent': 'Mozilla/5.0 Test', Origin: base, 'Sec-Fetch-Site': 'same-origin', ...headers } });
  const n = async base => (await (await fetch(base + '/api/counters')).json()).exports;
  try {
    assert.equal((await exp(s.base)).status, 204); assert.equal(await n(s.base), 1);              // counted
    assert.equal((await exp(s.base, { Origin: 'https://elsewhere.example' })).status, 403);       // another site
    assert.equal((await exp(s.base, { Origin: '' })).status, 403);                                // no Origin
    assert.equal((await exp(s.base, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await exp(s.base, { 'Content-Type': 'application/json' }, '{"n":1000}')).status, 413); // a body is never accepted
    assert.equal((await exp(s.base, { 'User-Agent': 'Googlebot/2.1' })).status, 204);            // bot: answered, not counted
    assert.equal((await fetch(s.base + '/api/exported')).status, 405);
    assert.equal(await n(s.base), 1);
    for (let i = 0; i < 25; i++) assert.equal((await exp(s.base)).status, 204);                 // answered, but at most 20 counted
    assert.equal(await n(s.base), 20);
    await new Promise(r => setTimeout(r, 1600));
  } finally { await s.stop(); }
  const s2 = await start({ DATA_DIR: dir });
  try { assert.equal(await n(s2.base), 20); } finally { await s2.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('usage counts: rate limit per IP', async () => {
  const dir = tmp(), s = await start({ STATS: 'on', DATA_DIR: dir, STATS_RATE: '3' });
  try {
    const codes = []; for (let i = 0; i < 5; i++) codes.push((await ev(s.base, { e: 'app_open' })).status);
    assert.deepEqual(codes, [204, 204, 204, 429, 429]);
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- strict Content-Security-Policy ----------
   The live pages are served with scripts allowed by hash only (server/csp.js) and the offline build forbids inline styles as well.
   These tests keep every page compatible with that, so a change cannot quietly need 'unsafe-inline' or 'unsafe-eval' again. */
const ROOT = path.join(__dirname, '..');
const { cspFor, inlineHashes } = require('./csp');
function htmlPages(){
  const out = ['/index.html', '/app/index.html'];
  const walk = d => { for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })){ const p = d + '/' + e.name; if (e.isDirectory()) walk(p); else if (e.name.endsWith('.html')) out.push(p); } };
  walk('/guides'); return out;
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('strict CSP: pages have no inline handlers, inline styles, eval or external resources', () => {
  for (const p of htmlPages()){
    const h = read(p);
    assert.doesNotMatch(h, /<[a-z][^<>]*\son[a-z]+\s*=\s*["']/i, p + ': inline event handler (blocked by script-src-attr)');
    assert.doesNotMatch(h, /<[a-z][^<>]*\sstyle\s*=\s*["']/i, p + ': style="" attribute (blocked by style-src-attr); use a class');
    assert.doesNotMatch(h, /setAttribute\(\s*['"]style['"]|\.cssText\s*=/, p + ': inline style set from script; use el.style.x');
    assert.doesNotMatch(h, /\beval\(|new Function\(|document\.write\(|setTimeout\(\s*['"`]|setInterval\(\s*['"`]|javascript:/, p + ': eval-like code (needs unsafe-eval)');
    for (const m of h.matchAll(/<(?:script|img|iframe)\b[^>]*\ssrc=["']([^"']+)|<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)/gi)){
      const u = m[1] || m[2]; assert.ok(!/^(?:https?:)?\/\//i.test(u), `${p}: external resource ${u}`);
    }
  }
});

test('strict CSP: the server sends each page a policy with its own script hashes and no unsafe-inline', async () => {
  const s = await start();
  try {
    for (const p of htmlPages()){
      const r = await fetch(s.base + p.replace(/index\.html$/, '')); assert.equal(r.status, 200, p);
      const csp = r.headers.get('content-security-policy'), dir = n => (csp.split(';').map(x => x.trim()).find(x => x.startsWith(n + ' ')) || '');
      const { scripts, styles } = inlineHashes(read(p));
      assert.ok(scripts.length > 0, p);
      assert.doesNotMatch(dir('script-src'), /unsafe-inline|unsafe-eval/, p);
      for (const hsh of scripts) assert.ok(dir('script-src').includes(hsh), `${p}: script hash missing`);
      assert.equal(dir('script-src-attr'), "script-src-attr 'none'", p);
      if (p === '/index.html') assert.match(dir('style-src'), /'unsafe-inline'/); // third-party Roadmaps embed injects styles
      else {
        assert.doesNotMatch(dir('style-src'), /unsafe-inline/, p);
        for (const hsh of styles) assert.ok(dir('style-src').includes(hsh), `${p}: style hash missing`);
        assert.equal(dir('style-src-attr'), "style-src-attr 'none'", p);
      }
      assert.match(csp, /frame-ancestors 'self'/);
    }
  } finally { await s.stop(); }
});

test('strict CSP: hashes are taken over LF line endings, as the browser does', () => {
  const lf = '<script>\nlet a = 1;\nlet b = 2;\n</script><style>\na{color:red}\n</style>';
  assert.equal(cspFor('/app/index.html', lf.replace(/\n/g, '\r\n')), cspFor('/app/index.html', lf));
  assert.match(cspFor('/app/index.html', lf), /'sha256-[A-Za-z0-9+/]+=*'/);
});

test('test hook: window.__diagramico only with ?debug=1 on localhost', () => {
  const h = read('/app/index.html');
  const m = /^(.*)window\.__diagramico\s*=/m.exec(h); assert.ok(m, 'hook not found');
  assert.match(m[1], /QS\.get\('debug'\) === '1' && \/\^\(localhost\|127\\\.0\\\.0\\\.1\|\\\[::1\\\]\)\$\/\.test\(location\.hostname\)/);
  assert.equal(h.match(/window\.__diagramico\s*=/g).length, 1);
});

test('offline build: one file, strict CSP, all checks pass', () => {
  const dir = tmp();
  const r = require('node:child_process').spawnSync(process.execPath, [path.join(ROOT, 'tools/build-offline.js')], { env: { ...process.env, OFFLINE_OUT_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const h = fs.readFileSync(path.join(dir, 'diagramico-offline.html'), 'utf8');
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(h)[1];
  assert.match(csp, /default-src 'none'/); assert.match(csp, /connect-src 'none'/); assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  const { scripts, styles } = inlineHashes(h);
  for (const x of [...scripts, ...styles]) assert.ok(csp.includes(x), 'hash missing from offline CSP');
  assert.doesNotMatch(h, /\bfetch\(|window\.__diagramico\s*=/);
  assert.match(fs.readFileSync(path.join(dir, 'diagramico-offline.html.sha256.txt'), 'utf8'), /^[0-9a-f]{64}  diagramico-offline\.html\n$/);
});

test('offline edition: served as a download, with a SHA-256 that matches a local build at the same commit', async () => {
  const s = await start({ GIT_COMMIT: 'abc1234def5678', RAILWAY_GIT_COMMIT_SHA: '' });
  try {
    const r = await fetch(s.base + '/download/diagramico-offline.html'); assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="diagramico-offline\.html"$/);
    assert.match(r.headers.get('content-security-policy'), /^sandbox/);
    const body = await r.text(), sha = require('node:crypto').createHash('sha256').update(body, 'utf8').digest('hex');
    assert.equal(r.headers.get('x-diagramico-sha256'), sha);
    const h = await fetch(s.base + '/download/diagramico-offline.html.sha256.txt'); assert.equal(h.status, 200);
    assert.equal(await h.text(), `${sha}  diagramico-offline.html\n`);
    assert.match(body, /built from source commit abc1234/);
    assert.equal(sha, require('../tools/build-offline').buildOffline({ commit: 'abc1234' }).sha256); // reproducible
    assert.equal((await fetch(s.base + '/download/', { method: 'GET' })).status, 404);
    assert.equal((await fetch(s.base + '/download/diagramico-offline.html', { method: 'POST' })).status, 405);
  } finally { await s.stop(); }
});

/* "Desenhar com IA": a fake OpenRouter stands in for the real one (OPENROUTER_BASE), so the test needs no key and no network. */
const http = require('node:http');
function fakeOpenRouter(reply){
  return new Promise(resolve => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b) });
        const [status, obj] = typeof reply === 'function' ? reply(seen.length) : reply;
        res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ base: 'http://127.0.0.1:' + srv.address().port, seen, close: () => new Promise(r => srv.close(r)) }));
  });
}
const aiPost = (base, body) => fetch(base + '/api/ai/diagram', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('AI drawing is off without a key: health says so and the endpoint is 404', async () => {
  const s = await start({ OPENROUTER_API_KEY: '' });
  try {
    assert.equal((await (await fetch(s.base + '/api/health')).json()).ai, false);
    assert.equal((await aiPost(s.base, { notes: 'x' })).status, 404);
  } finally { await s.stop(); }
});

test('AI drawing relays the notes and returns only the diagram text', async () => {
  const answer = '<think>planning</think>Here is your diagram:\n```\nDIAGRAM: Login\n\nNODES:\nN1 start: Abre\nN2 end: Entra\n\nFLOW:\nN1 > N2\n```\nHope it helps!';
  const fake = await fakeOpenRouter([200, { model: 'z-ai/glm-5.2:free', choices: [{ message: { content: answer } }] }]);
  const s = await start({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE: fake.base, AI_RATE: '2' });
  try {
    assert.equal((await (await fetch(s.base + '/api/health')).json()).ai, true);
    let r = await aiPost(s.base, { notes: 'O utilizador abre a app e entra.' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.text, 'DIAGRAM: Login\n\nNODES:\nN1 start: Abre\nN2 end: Entra\n\nFLOW:\nN1 > N2');
    assert.equal(j.model, 'z-ai/glm-5.2:free');
    const call = fake.seen[0];
    assert.equal(call.url, '/chat/completions');
    assert.equal(call.auth, 'Bearer test-key');
    assert.ok(call.body.models.length >= 1 && call.body.models.length <= 3);
    assert.equal(call.body.messages[1].content, 'O utilizador abre a app e entra.');
    assert.match(call.body.messages[0].content, /Diagramico AI text/);
    // bad requests never reach the model
    assert.equal((await aiPost(s.base, { notes: '   ' })).status, 400);
    assert.equal((await aiPost(s.base, { notes: 'x'.repeat(5000) })).status, 413);
    assert.equal(fake.seen.length, 1);
    // the per-IP hourly limit (AI_RATE=2) counts only the calls that reach the model
    assert.equal((await aiPost(s.base, { notes: 'mais uma' })).status, 200);
    assert.equal((await aiPost(s.base, { notes: 'e outra' })).status, 429);
    assert.equal(fake.seen.length, 2);
  } finally { await s.stop(); await fake.close(); }
});

test('AI drawing maps upstream failures to clear errors', async () => {
  const fake = await fakeOpenRouter(n => n === 1 ? [429, { error: { message: 'rate-limited upstream' } }]
    : n === 2 ? [200, { choices: [{ message: { content: 'Sorry, I cannot help with that.' } }] }]
    : [500, { error: { message: 'boom' } }]);
  const s = await start({ OPENROUTER_API_KEY: 'k', OPENROUTER_BASE: fake.base });
  try {
    let r = await aiPost(s.base, { notes: 'a' }); assert.equal(r.status, 429); assert.equal((await r.json()).error, 'busy');
    r = await aiPost(s.base, { notes: 'b' }); assert.equal(r.status, 502); assert.equal((await r.json()).error, 'format');
    r = await aiPost(s.base, { notes: 'c' }); assert.equal(r.status, 502); assert.equal((await r.json()).error, 'upstream');
  } finally { await s.stop(); await fake.close(); }
});
