#!/usr/bin/env node
/* Builds dist/diagramico-offline.html: the editor as ONE self-contained file that runs from disk (file://) with no network access at all.
   - CSS, the nimbleUI script and every font are inlined (fonts as data: URIs).
   - Content-Security-Policy is locked down: default-src 'none', connect-src 'none', no frames, no workers, no forms, images only data:/blob:.
   - The server features (health check, anonymous usage counts, short links #s=…) are removed from the code, not just blocked.
   Diagrams stay in the browser's localStorage, exactly like the online editor; use the JSON export for backups.
   Usage: node tools/build-offline.js */
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), APP = path.join(ROOT, 'app');
const OUT_DIR = path.join(ROOT, 'dist'), OUT = path.join(OUT_DIR, 'diagramico-offline.html');

let html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

// Replace exactly one occurrence, or fail loudly: if the editor changes, the build must not silently ship a network call.
function swap(label, find, repl){
  const n = typeof find === 'string' ? html.split(find).length - 1 : (html.match(new RegExp(find.source, find.flags.includes('g') ? find.flags : find.flags + 'g')) || []).length;
  if (n !== 1) throw new Error(`build-offline: "${label}" matched ${n} times (expected 1)`);
  html = html.replace(find, typeof repl === 'function' ? repl : () => repl);
}

function inlineCss(file){
  const dir = path.dirname(file);
  return fs.readFileSync(file, 'utf8').replace(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g, (m, u) => {
    if (/^data:/.test(u)) return m;
    const f = path.join(dir, u);
    if (!fs.existsSync(f)) throw new Error('build-offline: missing asset ' + f);
    const mime = /\.woff2$/.test(f) ? 'font/woff2' : /\.png$/.test(f) ? 'image/png' : /\.svg$/.test(f) ? 'image/svg+xml' : null;
    if (!mime) throw new Error('build-offline: unknown asset type ' + f);
    return `url(data:${mime};base64,${fs.readFileSync(f).toString('base64')})`;
  });
}

// 1. Strict CSP: nothing may be loaded from or sent to anywhere.
swap('csp', /<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src 'none'; media-src 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">\n<meta name="referrer" content="no-referrer">`);

// 2. Inline the stylesheets (with fonts) and the nimbleUI script.
html = html.replace(/<link rel="stylesheet" href="\.\.\/([^"]+)">/g, (m, rel) => `<style>\n${inlineCss(path.join(ROOT, rel))}\n</style>`);
swap('behaviors.js', '<script src="../assets/nimble/behaviors.js"></script>', () => {
  const js = fs.readFileSync(path.join(ROOT, 'assets/nimble/behaviors.js'), 'utf8');
  if (/<\/script/i.test(js)) throw new Error('build-offline: behaviors.js contains </script');
  return `<script>\n${js}\n</script>`;
});

// 3. Remove the server features from the code.
swap('health', /const health = \(\) => healthP[^\n]*\n[^\n]*fetch\('\/api\/health'[^\n]*\n/, `const health = () => Promise.resolve(null); // offline build: no server\n`);
swap('track', /function track\(name, once\)\{[\s\S]*?\n\}\n/, `function track(){} // offline build: no usage counts\n`);
swap('shortUrl', /async function shortUrl\(\)\{[\s\S]*?\n\}\n/, `async function shortUrl(){ throw new Error('offline'); }\n`);
swap('short open', /if \(m\[1\] === 's'\)\{[\s\S]*?\n    \}\n/, `if (m[1] === 's') throw new Error('offline build: no short links');\n`);
swap('test hook', /window\.__diagramico\s*=/, 'const __diagramicoTestHook =');

// 4. Belt and braces: no network API may remain reachable, even if a later change adds one.
const guard = `<script>
/* offline build: the page may not talk to the network */
(function(){ var no = function(){ return Promise.reject(new Error('offline build')); };
  try { window.fetch = no; } catch(e){}
  try { navigator.sendBeacon = function(){ return false; }; } catch(e){}
  try { window.XMLHttpRequest = undefined; window.WebSocket = undefined; window.EventSource = undefined; } catch(e){}
})();
</script>`;
swap('guard', '<title>Diagramico</title>', `<title>Diagramico (offline)</title>\n${guard}`);

// 5. Checks.
const left = [...html.matchAll(/(?:src|href)=["'](?!data:|#|\$\{)[^"']+/g)].map(m => m[0]);
if (left.length) throw new Error('build-offline: external references left: ' + left.join(', '));
const fetches = (html.match(/\bfetch\(/g) || []).length;
if (fetches) throw new Error(`build-offline: ${fetches} fetch( calls left`);

fs.mkdirSync(OUT_DIR, {recursive: true});
fs.writeFileSync(OUT, html);
console.log(`${path.relative(ROOT, OUT)}  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
