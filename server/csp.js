/* Content-Security-Policy for the site's HTML pages, built from each page's own content.

   Inline <script> and <style> blocks are allowed by their SHA-256 hash instead of 'unsafe-inline', so markup injected into a page
   (an XSS) cannot run script. The hashes are computed when a page is first served (and again when the file changes), so editing a
   page never needs a hand-maintained list.

   Line endings: the browser's HTML parser turns CRLF into LF before it hashes an inline block, so the hash is taken over the
   LF-normalized text. A file checked out with CRLF (Windows) would otherwise get hashes that never match and the page would break.

   Pages:
   - The editor (/app/) and the guides: scripts and styles by hash only; no inline event handlers (script-src-attr 'none') and no
     style="" attributes (style-src-attr 'none'). Setting el.style.x from script (CSSOM) is still allowed, and that is what they use.
   - The landing page (/index.html) also loads the Roadmaps embed (roadmaps.monco.io), a third-party script that injects its own
     styles, and posts the waitlist form to Formspree, so its styles stay 'unsafe-inline'. Its scripts are still hash-only.

   The pages also keep a <meta> CSP (for static hosting such as GitHub Pages); when both exist the browser enforces both, so the
   stricter header wins. */
'use strict';
const crypto = require('crypto');

const lf = s => s.replace(/\r\n?/g, '\n');
const hash = s => `'sha256-${crypto.createHash('sha256').update(lf(s), 'utf8').digest('base64')}'`;

/* Hashes of the inline blocks of a page. <script src=…> is covered by 'self', so only scripts without src are hashed. */
/* Scans like the HTML parser: text inside <!-- comments --> is skipped (a comment that mentions "<script>" is not a script), and the
   content of a <script>/<style> runs to its closing tag, whatever it contains. */
function inlineHashes(html){
  const scripts = [], styles = [], re = /<!--|<(script|style)(\s[^>]*)?>/gi;
  let m;
  while ((m = re.exec(html))){
    if (m[0] === '<!--'){ const end = html.indexOf('-->', re.lastIndex); if (end < 0) break; re.lastIndex = end + 3; continue; }
    const tag = m[1].toLowerCase(), end = new RegExp(`</${tag}`, 'gi'); end.lastIndex = re.lastIndex; // a regex, not toLowerCase(): that can change the string's length
    const close = end.exec(html) ? end.lastIndex - tag.length - 2 : -1;
    if (close < 0) break;
    const body = html.slice(re.lastIndex, close);
    if (tag === 'style') styles.push(hash(body)); else if (!/\ssrc\s*=/i.test(m[2] || '')) scripts.push(hash(body));
    re.lastIndex = close;
  }
  return { scripts: [...new Set(scripts)], styles: [...new Set(styles)] };
}

const LANDING = '/index.html';

/* urlPath: the page's public path, e.g. /index.html, /app/index.html, /guides/en/index.html. html: its content. */
function cspFor(urlPath, html){
  const { scripts, styles } = inlineHashes(html), landing = urlPath === LANDING;
  return [
    "default-src 'self'",
    `script-src 'self' ${scripts.join(' ')}${landing ? ' https://roadmaps.monco.io' : ''}`.replace(/\s+$/, ''),
    "script-src-attr 'none'",
    landing ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' ${styles.join(' ')}`.replace(/\s+$/, ''),
    ...(landing ? [] : ["style-src-attr 'none'"]),
    "font-src 'self'",
    "img-src 'self' data: blob:",
    landing ? "connect-src 'self' https://formspree.io https://roadmaps.monco.io" : "connect-src 'self'",
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

module.exports = { cspFor, inlineHashes, lf };
