#!/usr/bin/env node
/* =====================================================================================================================================
   Diagramico offline build
   -------------------------------------------------------------------------------------------------------------------------------------
   Writes dist/diagramico-offline.html: the editor as ONE self-contained file that is opened straight from disk (file://), with no
   server, no install and no network access. Made for managed / locked-down work laptops and for a security review.

   What the build does (every change is marked "[OFFLINE BUILD]" in the output, so a reviewer can find each one):
     1. Inlines the CSS, the nimbleUI script and every font (fonts as data: URIs). Nothing is loaded from anywhere.
     2. Removes the server features from the code: health check, anonymous usage counts, short links (#s=…), the test hook.
     3. Adds a guard script that disables the browser's network APIs (fetch, XHR, WebSocket, EventSource, sendBeacon, WebRTC,
        workers, window.open), in case a later editor change adds a call the CSP would not catch (WebRTC is not covered by CSP).
     4. Sets a strict Content-Security-Policy WITHOUT 'unsafe-inline' and WITHOUT 'unsafe-eval': each inline <script> and <style>
        block is allowed by its SHA-256 hash only, so injected markup can never run script or add styles.
     5. Adds a reviewer header (HTML comment at the top of the file) and writes the file's SHA-256 next to it.

   The build fails, instead of shipping, if any expected code is not found exactly once, or if any external reference, fetch( call,
   inline event handler, inline style attribute or eval-like call is left in the output.

   Usage: node tools/build-offline.js      (or: npm run build:offline)
   ===================================================================================================================================== */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..'), APP = path.join(ROOT, 'app');
const TAG = '[OFFLINE BUILD]';
const sha256 = (s, enc = 'base64') => crypto.createHash('sha256').update(s, 'utf8').digest(enc);

/* Line endings: the HTML parser turns CRLF into LF before the browser hashes an inline block, so the whole page is built with LF
   (Windows checkouts may have CRLF), or the CSP hashes below would not match and the browser would refuse to run the code. */
const lf = s => s.replace(/\r\n?/g, '\n');
/* Builds the page and returns it with its SHA-256. commit: the source commit to name in the reviewer header (the server passes the
   deployed commit); without it, git is asked. Pure apart from reading the source files, so the server can call it too. */
function buildOffline({ commit } = {}){
/* (body not indented: several template literals below are multi-line text that goes into the file as written) */
let html = lf(fs.readFileSync(path.join(APP, 'index.html'), 'utf8'));

/* Replace exactly one occurrence, or fail loudly: if the editor changes, the build must not silently ship a network call. */
function swap(label, find, repl){
  const re = typeof find === 'string' ? null : new RegExp(find.source, find.flags.replace('g', '') + 'g');
  const n = re ? (html.match(re) || []).length : html.split(find).length - 1;
  if (n !== 1) throw new Error(`build-offline: "${label}" matched ${n} times (expected 1)`);
  html = html.replace(find, typeof repl === 'function' ? repl : () => repl);
}

/* CSS with its url(...) assets turned into data: URIs. */
function inlineCss(file){
  const dir = path.dirname(file);
  return lf(fs.readFileSync(file, 'utf8')).replace(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g, (m, u) => {
    if (/^data:/.test(u)) return m;
    const f = path.join(dir, u);
    if (!fs.existsSync(f)) throw new Error('build-offline: missing asset ' + f);
    const mime = /\.woff2$/.test(f) ? 'font/woff2' : /\.png$/.test(f) ? 'image/png' : /\.svg$/.test(f) ? 'image/svg+xml' : null;
    if (!mime) throw new Error('build-offline: unknown asset type ' + f);
    return `url(data:${mime};base64,${fs.readFileSync(f).toString('base64')})`;
  });
}

/* ---------- 1. Inline stylesheets (with fonts) and the nimbleUI script ---------- */
html = html.replace(/<link rel="stylesheet" href="\.\.\/([^"]+)">/g, (m, rel) =>
  `<!-- ${TAG} inlined from ${rel} (fonts embedded as data: URIs) -->\n<style>\n${inlineCss(path.join(ROOT, rel))}\n</style>`);
swap('behaviors.js', '<script src="../assets/nimble/behaviors.js"></script>', () => {
  const js = lf(fs.readFileSync(path.join(ROOT, 'assets/nimble/behaviors.js'), 'utf8'));
  if (/<\/script/i.test(js)) throw new Error('build-offline: behaviors.js contains </script');
  return `<!-- ${TAG} inlined from assets/nimble/behaviors.js (UI helpers: toasts, menus, dialogs; no network code) -->\n<script>\n${js}\n</script>`;
});

/* ---------- 2. Remove the server features from the code ---------- */
swap('health', /const health = \(\) => healthP[^\n]*\n[^\n]*fetch\('\/api\/health'[^\n]*\n/,
  `/* ${TAG} removed: GET /api/health (asked the web server which optional features are on). There is no server. */\nconst health = () => Promise.resolve(null);\n`);
swap('track', /function track\(name, once\)\{[\s\S]*?\n\}\n/,
  `/* ${TAG} removed: anonymous usage counts (POST /api/event). Nothing is ever sent. */\nfunction track(){}\n`);
swap('countExported', /function countExported\(\)\{[\s\S]*?\n\}\n/,
  `/* ${TAG} removed: public export counter (POST /api/exported). Nothing is ever sent. */\nfunction countExported(){}\n`);
swap('shortUrl', /async function shortUrl\(\)\{[\s\S]*?\n\}\n/,
  `/* ${TAG} removed: short links (POST /api/short stored a diagram on the server). Never offered offline. */\nasync function shortUrl(){ throw new Error('offline'); }\n`);
swap('short open', /if \(m\[1\] === 's'\)\{[\s\S]*?\n    \}\n/,
  `/* ${TAG} removed: opening a short link (GET /api/short/ID). */\n    if (m[1] === 's') throw new Error('offline build: no short links');\n`);
swap('aiRequest', /async function aiRequest\(notes\)\{[\s\S]*?\n\}\n/,
  `/* ${TAG} removed: "Desenhar com IA" (POST /api/ai/diagram sent the notes to the server). Never offered offline. */\nasync function aiRequest(){ throw new Error('offline'); }\n`);
swap('test hook', /if \(QS\.get\('debug'\) === '1'[^\n]*?\) window\.__diagramico =/,
  `/* ${TAG} test hook never exposed (the web version only exposes it with ?debug=1 on localhost) */ const __diagramicoTestHook =`);

/* ---------- 3. Network guard ---------- */
const guard = `<!-- ${TAG} network guard: runs before any other script. Second line of defence behind the Content-Security-Policy:
     switches off every browser API that can send data out, including WebRTC, which CSP does not cover. -->
<script>
(function () {
  'use strict';
  var off = function () { throw new Error('Diagramico offline build: network access is disabled'); };
  var lock = function (obj, name, value) { try { Object.defineProperty(obj, name, { value: value, writable: false, configurable: false }); } catch (e) {} };
  lock(window, 'fetch', function () { return Promise.reject(new Error('Diagramico offline build: network access is disabled')); });
  ['XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
   'Worker', 'SharedWorker'].forEach(function (n) { lock(window, n, undefined); });
  lock(window, 'open', function () { return null; });
  try { lock(Navigator.prototype, 'sendBeacon', function () { return false; }); } catch (e) {}
  try { if ('serviceWorker' in navigator) lock(Navigator.prototype, 'serviceWorker', undefined); } catch (e) {}
})();
</script>`;
swap('guard', '<title>Diagramico</title>', `<title>Diagramico (offline)</title>\n<meta http-equiv="x-dns-prefetch-control" content="off">\n<meta name="referrer" content="no-referrer">\n${guard}`);

/* ---------- 4. Checks on the code that will ship ---------- */
const fail = (what, list) => { if (list.length) throw new Error(`build-offline: ${what}: ${list.slice(0, 5).join(' | ')}`); };
fail('external references left', [...html.matchAll(/\s(?:src|href)=["'](?!data:|#|\$\{)[^"']+/g)].map(m => m[0]));
fail('fetch( calls left', [...html.matchAll(/\bfetch\(/g)].map(m => m[0]));
fail('eval-like calls', [...html.matchAll(/\beval\(|new Function\(|document\.write\(|setTimeout\(\s*['"`]|setInterval\(\s*['"`]|javascript:/g)].map(m => m[0]));
fail('inline event handlers (blocked by CSP)', [...html.matchAll(/<[a-z][^<>]*\son[a-z]+=["']/gi)].map(m => m[0].slice(0, 80)));
fail('inline style attributes (blocked by CSP)', [...html.matchAll(/<[a-z][^<>]*\sstyle=["']/gi)].map(m => m[0].slice(0, 80)));
fail('setAttribute("style") / cssText (blocked by CSP)', [...html.matchAll(/setAttribute\(\s*['"]style['"]|\.cssText\s*=/g)].map(m => m[0]));

/* ---------- 5. Strict CSP, by hash ---------- */
const blocks = (tag) => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => `'sha256-${sha256(m[1])}'`);
if ((html.match(/<script\b/g) || []).length !== blocks('script').length) throw new Error('build-offline: a <script> tag has attributes; hash it by hand');
if ((html.match(/<style\b/g) || []).length !== blocks('style').length) throw new Error('build-offline: a <style> tag has attributes; hash it by hand');
const CSP = [
  "default-src 'none'",                              // anything not listed below is forbidden
  `script-src ${blocks('script').join(' ')}`,        // only these exact inline scripts; no 'unsafe-inline', no 'unsafe-eval'
  "script-src-attr 'none'",                          // no onclick="…" style handlers
  `style-src ${blocks('style').join(' ')}`,          // only these exact inline stylesheets
  "style-src-attr 'none'",                           // no style="…" attributes
  "font-src data:",                                  // the embedded fonts
  "img-src data:",                                   // the embedded icon and pictures the user inserts (read as data: URLs)
  "connect-src 'none'", "media-src 'none'", "frame-src 'none'", "child-src 'none'", "worker-src 'none'", "manifest-src 'none'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');
swap('csp', /<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
  `<!-- ${TAG} Content-Security-Policy: nothing may be loaded or sent; only the inline blocks below, by their SHA-256, may run. -->\n<meta http-equiv="Content-Security-Policy" content="${CSP}">`);

/* ---------- 6. Reviewer header ---------- */
if (!commit){ commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim() + (execFileSync('git', ['status', '--porcelain', '--', 'app', 'assets', 'tools'], { cwd: ROOT }).toString().trim() ? '-modified' : ''); } catch (e) {} }
const header = `<!--
  =================================================================================================================================
  DIAGRAMICO - OFFLINE EDITION              REVIEWER NOTES                    built from source commit ${commit}
  =================================================================================================================================
  WHAT IT IS   A diagram editor (flowcharts, user flows, swimlanes) in one HTML file. Opened by double-clicking; runs in the browser.
               No installation, no executable, no macros, no add-ons, no server, no account.

  NETWORK      None. Enforced three ways:
                 1. Content-Security-Policy (meta tag below): default-src 'none', connect-src 'none'; no frames, workers or forms.
                 2. A guard script, run first, disables fetch, XHR, WebSocket, EventSource, sendBeacon, WebRTC, workers, window.open.
                 3. The code that talked to the web version's server was removed at build time (search for "${TAG}").
               The file has no external references: no URLs to load, every font and style is embedded.

  CODE         No 'unsafe-inline', no 'unsafe-eval': each of the inline <script>/<style> blocks is allowed only by its SHA-256 hash.
               No eval / new Function / document.write; no inline event handlers; no inline style attributes.
               User text (shape labels, names, imported files) is rendered with textContent or on a <canvas>, never as HTML.
               Imported files (JSON, draw.io, Visio, Mermaid, text) are parsed and validated field by field; size limits apply.

  DATA         Diagrams are kept in this browser's localStorage on this computer, unencrypted (protected by the OS login and disk
               encryption). They leave the computer only when the user exports a file (JSON, PNG, SVG, text), copies to the clipboard,
               or copies a "share link" (#d=...), which carries the diagram inside the link itself.

  INTEGRITY    The SHA-256 of this file is published next to it (diagramico-offline.html.sha256.txt). On Windows:
                   Get-FileHash .\\diagramico-offline.html -Algorithm SHA256
               Any change to the file changes the hash, and changing an inline script also makes the browser refuse to run it.

  SOURCE       Open source (MIT): github.com/dferreiramarques/diagramico - app/index.html, built by tools/build-offline.js.
  =================================================================================================================================
-->
`;
swap('doctype', /^<!doctype html>\n/i, `<!doctype html>\n${header}`);

  return { html, sha256: crypto.createHash('sha256').update(html, 'utf8').digest('hex'), commit };
}

module.exports = { buildOffline };

/* ---------- command line: write dist/diagramico-offline.html and its .sha256.txt ---------- */
if (require.main === module){
  /* OFFLINE_OUT_DIR (optional) writes somewhere else: the tests use it. */
  const OUT_DIR = process.env.OFFLINE_OUT_DIR ? path.resolve(process.env.OFFLINE_OUT_DIR) : path.join(ROOT, 'dist'), OUT = path.join(OUT_DIR, 'diagramico-offline.html');
  const { html, sha256: fileHash, commit } = buildOffline();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, html);
  fs.writeFileSync(OUT + '.sha256.txt', `${fileHash}  diagramico-offline.html\n`);
  console.log(`${path.relative(ROOT, OUT)}  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB  sha256 ${fileHash}  (commit ${commit})`);
}
