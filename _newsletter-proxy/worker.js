/*
 * Headroom Studio newsletter proxy (Cloudflare Worker)
 * ----------------------------------------------------
 * Deployed at https://api.headroomstudio.dev
 *
 *   POST /s/<list>   signup from the site forms (<list> = main | lyra | audita; all three
 *                    feed the one "Release news" segment, the paths stay so the forms keep working)
 *   GET  /confirm    the page the confirmation email links to: one Confirm button, nothing else
 *   POST /confirm    the button: creates the contact in Resend and adds it to the segment
 *
 * Signup pipeline:
 *   POST -> list -> honeypot -> email -> per-IP throttle -> Turnstile siteverify
 *        -> one confirmation email through Resend (/emails)
 *
 * Double opt-in is ours: a signup never creates a contact. It only sends an email whose link
 * carries a stateless signed token (HMAC-SHA256 over the address and an expiry, keyed by
 * CONFIRM_SECRET). The link opens a page; the contact is created only by the POST that page's
 * button sends, so mail scanners that fetch every link never subscribe anyone.
 *
 * Secrets (set once, never committed):
 *   RESEND_API_KEY     Resend key with full access (contacts need it)
 *   TURNSTILE_SECRET   Turnstile widget secret key
 *   CONFIRM_SECRET     random 32 bytes, signs confirmation tokens (rotating it voids open links)
 */

// Resend segment "Release news". Not a secret: nothing can be done with it without the key.
const SEGMENT_ID = 'e0ca6b45-a034-4431-8160-d8e4225d71b9';

// Path keys the forms use. All map to the one segment; anything else is rejected.
const LISTS = ['main', 'lyra', 'audita'];

const FROM = 'Headroom Studio <news@headroomstudio.dev>';
const REPLY_TO = 'hello@headroomstudio.dev';
const SITE = 'https://headroomstudio.dev';
const MARK = SITE + '/assets/headroom-mark-mail-64.png';
const RESEND = 'https://api.resend.com';

const TOKEN_DAYS = 7;

const ALLOWED_ORIGINS = [
  'https://headroomstudio.dev',
  'https://www.headroomstudio.dev',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

// Hidden decoy field. Real users never see it (CSS off-screen, tabindex -1,
// autocomplete off). A non-empty value means a bot.
const HONEYPOT_FIELD = 'hp_url';

// Turnstile binds each token to this action string (set as data-action on the widget).
const TURNSTILE_ACTION = 'subscribe';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : 'https://headroomstudio.dev';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Throttle
// ---------------------------------------------------------------------------

// Per-IP throttle via the Cache API. Per-colo and non-atomic, so it is approximate:
// a backstop against concentrated bursts, not the security boundary. The real gate is
// the Turnstile siteverify below; the dashboard rate-limit rule adds an edge layer.
const RL_LIMIT = 5;    // max attempts ...
const RL_WINDOW = 60;  // ... per this many seconds, per IP and bucket

async function rateLimited(bucket, ip) {
  const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
  if (!cache) return false; // no Cache API (e.g. unit tests) -> don't throttle
  const key = new Request('https://ratelimit.internal/' + bucket + '/' + encodeURIComponent(ip));
  const now = Date.now();
  let count = 0;
  let resetAt = now + RL_WINDOW * 1000;
  const hit = await cache.match(key);
  if (hit) {
    count = parseInt(hit.headers.get('x-rl-count') || '0', 10) || 0;
    resetAt = parseInt(hit.headers.get('x-rl-reset') || '0', 10) || resetAt;
    if (resetAt <= now) { count = 0; resetAt = now + RL_WINDOW * 1000; } // window rolled over
  }
  count += 1;
  const ttl = Math.max(1, Math.ceil((resetAt - now) / 1000));
  await cache.put(key, new Response('', {
    headers: { 'x-rl-count': String(count), 'x-rl-reset': String(resetAt), 'Cache-Control': 'max-age=' + ttl },
  }));
  return count > RL_LIMIT;
}

// ---------------------------------------------------------------------------
// Turnstile
// ---------------------------------------------------------------------------

// Server-side Turnstile validation. Returns true only if Cloudflare confirms the token.
async function verifyTurnstile(token, ip, secret) {
  if (!token) return false;
  try {
    const body = new URLSearchParams();
    body.set('secret', secret);
    body.set('response', token);
    if (ip && ip !== 'unknown') body.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
    });
    const data = await r.json().catch(() => null);
    if (!data || data.success !== true) return false;
    // Bind the token to our widget action. Tokens are single-use and ~300s lived,
    // so siteverify also rejects replayed tokens.
    if (TURNSTILE_ACTION && data.action && data.action !== TURNSTILE_ACTION) return false;
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Confirmation token: "<exp>.<b64url(email)>.<b64url(hmac)>"
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Expiry is aligned to the hour, so every signup for one address within the same hour
// produces the same token and the same email; the Resend idempotency key then sends it once.
function tokenExpiry(nowMs) {
  const hour = Math.floor(nowMs / 3600000);
  return (hour + 1) * 3600 + TOKEN_DAYS * 86400;
}

async function signToken(email, exp, secret) {
  const payload = exp + '.' + b64url(enc.encode(email));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode('confirm:v1:' + payload));
  return payload + '.' + b64url(new Uint8Array(sig));
}

// Returns { email } for a valid token, { expired: true } for a well-signed old one, or null.
async function verifyToken(token, secret, nowMs) {
  if (typeof token !== 'string' || token.length > 1024) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !/^\d{1,12}$/.test(parts[0])) return null;
  let sig, email;
  try {
    sig = unb64url(parts[2]);
    email = dec.decode(unb64url(parts[1]));
  } catch (e) {
    return null;
  }
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), sig, enc.encode('confirm:v1:' + parts[0] + '.' + parts[1]));
  if (!ok || !EMAIL.test(email)) return null;
  if (parseInt(parts[0], 10) * 1000 < nowMs) return { expired: true };
  return { email };
}

async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Resend
// ---------------------------------------------------------------------------

function resend(env, method, path, body, extra) {
  return fetch(RESEND + path, {
    method,
    headers: {
      'Authorization': 'Bearer ' + env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      'User-Agent': 'headroom-newsletter',
      ...(extra || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function confirmEmail(link) {
  const subject = 'Confirm your Headroom Studio newsletter subscription';
  const text = [
    'Confirm your subscription',
    '',
    'This address was entered on headroomstudio.dev to get the Headroom Studio newsletter: release news, a few emails a year.',
    '',
    'To confirm, open this link and press Confirm:',
    link,
    '',
    'The link works for ' + TOKEN_DAYS + ' days. If you did not sign up, ignore this email and the address is not added.',
    '',
    'Headroom Studio',
    SITE.replace('https://', ''),
  ].join('\n');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${esc(subject)}</title>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (prefers-color-scheme:dark){
.hr-bg{background:#0a0a0d !important}
.hr-card{background:#16161b !important;border:1px solid #26262e !important}
.hr-h{color:#eeeef6 !important}
.hr-t{color:#b4b4c2 !important}
.hr-m,.hr-f,.hr-f a{color:#80808d !important}
}
</style></head>
<body class="hr-bg" style="margin:0;padding:0;background:#f4f4f7;">
<table class="hr-bg" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f7;"><tr><td align="center" style="padding:32px 16px;">
<table class="hr-card" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e6e6ee;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Helvetica Neue',Helvetica,Arial,sans-serif;color:#1d1d24;">
<tr><td style="padding:28px 32px 0;">
<img src="${MARK}" width="32" height="32" alt="Headroom Studio" style="display:block;border:0;border-radius:7px;">
</td></tr>
<tr><td style="padding:20px 32px 0;">
<h1 class="hr-h" style="margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:600;color:#1d1d24;">Confirm your subscription</h1>
<p class="hr-t" style="margin:0 0 20px;font-size:15px;line-height:1.5;color:#3c3c48;">This address was entered on headroomstudio.dev to get the Headroom Studio newsletter: release news, a few emails a year.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:9px;background:#7c84f6;">
<a href="${esc(link)}" style="display:inline-block;padding:11px 20px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:9px;">Confirm subscription</a>
</td></tr></table>
<p class="hr-m" style="margin:20px 0 0;font-size:13px;line-height:1.5;color:#72727f;">The link opens a page with a Confirm button and works for ${TOKEN_DAYS} days. If you did not sign up, ignore this email and the address is not added.</p>
</td></tr>
<tr><td style="padding:24px 32px 28px;">
<p class="hr-f" style="margin:0;font-size:12px;line-height:1.5;color:#9a9aa6;">Headroom Studio, <a href="${SITE}" style="color:#9a9aa6;">headroomstudio.dev</a></p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

async function sendConfirmation(env, email, origin) {
  const exp = tokenExpiry(Date.now());
  const token = await signToken(email, exp, env.CONFIRM_SECRET);
  const link = origin + '/confirm?t=' + encodeURIComponent(token);
  const { subject, text, html } = confirmEmail(link);
  // Same address + same hour -> same key and same payload; Resend sends it once.
  const key = 'newsletter-confirm/' + (await sha256hex(email)) + '/' + exp;
  const r = await resend(env, 'POST', '/emails', {
    from: FROM,
    to: [email],
    reply_to: REPLY_TO,
    subject,
    text,
    html,
  }, { 'Idempotency-Key': key });
  return r.status;
}

// Creates the contact in the segment, or, when it exists, re-subscribes it (the button press
// is fresh consent) and adds it to the segment. Returns true when the address is subscribed.
async function subscribe(env, email) {
  const path = '/contacts/' + encodeURIComponent(email);
  const got = await resend(env, 'GET', path);
  if (got.status === 404) {
    const r = await resend(env, 'POST', '/contacts', {
      email,
      unsubscribed: false,
      segments: [{ id: SEGMENT_ID }],
    });
    return r.ok;
  }
  if (!got.ok) return false;
  const contact = await got.json().catch(() => ({}));
  if (contact.unsubscribed) {
    const r = await resend(env, 'PATCH', path, { unsubscribed: false });
    if (!r.ok) return false;
  }
  const segs = await resend(env, 'GET', path + '/segments');
  if (segs.ok) {
    const list = await segs.json().catch(() => ({}));
    if (Array.isArray(list.data) && list.data.some((s) => s && s.id === SEGMENT_ID)) return true;
  }
  const add = await resend(env, 'POST', path + '/segments/' + SEGMENT_ID);
  return add.ok;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src " + SITE + "; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(status, title, body) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} - Headroom Studio</title>
<style>
:root{color-scheme:dark;--bg:#0a0a0d;--card:#101013;--border:#1c1c22;--text:#eeeef6;--text-2:#a9a9b8;--text-3:#72727f;--accent:#7c84f6;--accent-soft:#a0aaff}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f4f7;--card:#ffffff;--border:#e2e2ea;--text:#1d1d24;--text-2:#3c3c48;--text-3:#72727f}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:32px 16px;background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,'SF Pro Text','Helvetica Neue',sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:32px}
img{display:block;border-radius:7px;margin-bottom:20px}
h1{margin:0 0 10px;font:600 22px/1.3 -apple-system,BlinkMacSystemFont,'SF Pro Display',sans-serif}
p{margin:0 0 16px;color:var(--text-2)}
p.small{font-size:14px;color:var(--text-3);margin:16px 0 0}
strong{color:var(--text);font-weight:600;word-break:break-all}
a{color:var(--accent-soft)}
button{font:600 15px/1 -apple-system,BlinkMacSystemFont,sans-serif;color:#fff;background:var(--accent);border:0;border-radius:9px;padding:12px 22px;cursor:pointer}
button:hover{filter:brightness(1.08)}
button:focus-visible{outline:2px solid var(--accent-soft);outline-offset:2px}
</style></head>
<body><main>
<img src="${MARK}" width="32" height="32" alt="Headroom Studio">
${body}
</main></body></html>`;
  return new Response(html, { status, headers: PAGE_HEADERS });
}

const BACK = `<p class="small"><a href="${SITE}">headroomstudio.dev</a></p>`;

function confirmPage(email, token) {
  return page(200, 'Confirm your subscription', `<h1>Confirm your subscription</h1>
<p>Subscribe <strong>${esc(email)}</strong> to the Headroom Studio newsletter.</p>
<form method="post" action="/confirm"><input type="hidden" name="t" value="${esc(token)}"><button type="submit">Confirm</button></form>
<p class="small">Nothing is added until you press Confirm. To cancel, close this page.</p>`);
}

const expiredPage = () => page(410, 'Link expired', `<h1>This link has expired</h1>
<p>Confirmation links work for ${TOKEN_DAYS} days. Sign up again on headroomstudio.dev and a new link will arrive.</p>${BACK}`);

const invalidPage = () => page(400, 'Link not valid', `<h1>This link is not valid</h1>
<p>Open the link from the confirmation email exactly as it arrived, or sign up again on headroomstudio.dev.</p>${BACK}`);

const donePage = (email) => page(200, 'Subscribed', `<h1>You're subscribed</h1>
<p>The newsletter goes to <strong>${esc(email)}</strong> from news@headroomstudio.dev. Every email has an unsubscribe link.</p>${BACK}`);

const failedPage = () => page(502, 'Not saved', `<h1>That did not go through</h1>
<p>The subscription could not be saved just now. Go back and press Confirm again in a minute, or email <a href="mailto:hello@headroomstudio.dev">hello@headroomstudio.dev</a>.</p>`);

const busyPage = () => page(429, 'Too many tries', `<h1>Too many tries</h1>
<p>Wait a minute, then go back and press Confirm again.</p>`);

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleConfirm(request, env, url) {
  if (!env.RESEND_API_KEY || !env.CONFIRM_SECRET) return failedPage();

  if (request.method === 'GET' || request.method === 'HEAD') {
    // Render only. A GET never subscribes, so link scanners and prefetchers are harmless.
    const token = url.searchParams.get('t') || '';
    const v = await verifyToken(token, env.CONFIRM_SECRET, Date.now());
    if (!v) return invalidPage();
    if (v.expired) return expiredPage();
    return confirmPage(v.email, token);
  }

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  }

  // The button posts from our own page. Browsers send this Worker's origin, or "null" because
  // the page is served with Referrer-Policy: no-referrer; refuse any other site. The token is
  // the real check, this only keeps foreign pages from driving the button.
  const origin = request.headers.get('Origin');
  if (origin && origin !== 'null' && origin !== url.origin && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
    return invalidPage();
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (await rateLimited('confirm', ip)) return busyPage();

  let token = '';
  try {
    const form = await request.formData();
    token = String(form.get('t') || '');
  } catch (e) {
    token = '';
  }
  const v = await verifyToken(token, env.CONFIRM_SECRET, Date.now());
  if (!v) return invalidPage();
  if (v.expired) return expiredPage();

  let ok = false;
  try {
    ok = await subscribe(env, v.email);
  } catch (e) {
    ok = false;
  }
  return ok ? donePage(v.email) : failedPage();
}

async function handleSignup(request, env, url, headers) {
  // Cheap pre-filter: a present Origin must be one of ours. Bypassable by non-browser
  // clients (they can forge or omit it), so this is defense-in-depth, not the gate.
  // Missing Origin is allowed (some privacy tools strip it); Turnstile is the real check.
  const origin = request.headers.get('Origin') || '';
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ success: false, error: 'bad_origin' }, 403, headers);
  }

  // /s/main -> "main", /s/lyra -> "lyra", bare /s -> "main"
  const key = url.pathname.replace(/^\/+s(?:\/|$)/, '').replace(/\/+$/, '') || 'main';
  if (!LISTS.includes(key)) {
    return json({ success: false, error: 'unknown_list' }, 400, headers);
  }

  if (!env.RESEND_API_KEY || !env.TURNSTILE_SECRET || !env.CONFIRM_SECRET) {
    return json({ success: false, error: 'not_configured' }, 500, headers);
  }

  // Read email, Turnstile token, and honeypot from form-urlencoded (our JS + native
  // posts) or JSON.
  let email = '', tsToken = '', honeypot = '';
  const ct = request.headers.get('Content-Type') || '';
  try {
    if (ct.indexOf('application/json') !== -1) {
      const b = await request.json();
      email = String((b && b.email) || '').trim();
      tsToken = String((b && b['cf-turnstile-response']) || '').trim();
      honeypot = String((b && b[HONEYPOT_FIELD]) || '').trim();
    } else {
      const form = await request.formData();
      email = String(form.get('email') || form.get('fields[email]') || '').trim();
      tsToken = String(form.get('cf-turnstile-response') || '').trim();
      honeypot = String(form.get(HONEYPOT_FIELD) || '').trim();
    }
  } catch (e) {
    email = '';
  }
  email = email.toLowerCase();

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const navigate = request.headers.get('Sec-Fetch-Mode') === 'navigate'
    || (request.headers.get('Accept') || '').indexOf('text/html') !== -1;

  // Honeypot tripped: pretend success so the bot learns nothing, but never send anything.
  if (honeypot) {
    if (navigate) {
      return new Response(null, { status: 303, headers: { ...headers, Location: SITE + '/?subscribed=1' } });
    }
    return json({ success: true }, 200, headers);
  }

  if (email.length > 254 || !EMAIL.test(email)) {
    return json({ success: false, error: 'invalid_email' }, 400, headers);
  }

  // Per-IP backstop before the network siteverify, so floods from one IP are cheap to drop.
  if (await rateLimited('signup', ip)) {
    return json({ success: false, error: 'rate_limited' }, 429, headers);
  }

  // The gate: server-side Turnstile validation. No valid token -> no email.
  if (!(await verifyTurnstile(tsToken, ip, env.TURNSTILE_SECRET))) {
    return json({ success: false, error: 'challenge_failed' }, 403, headers);
  }

  let status = 0;
  try {
    status = await sendConfirmation(env, email, url.origin);
  } catch (e) {
    return json({ success: false, error: 'upstream_unreachable' }, 502, headers);
  }
  const ok = status >= 200 && status < 300;

  // A no-JS native form post navigates; send it to a friendly page instead of raw JSON.
  if (navigate) {
    return new Response(null, { status: 303, headers: { ...headers, Location: SITE + (ok ? '/?subscribed=1' : '/?subscribed=0') } });
  }
  if (ok) return json({ success: true }, 200, headers);
  return json({ success: false, error: 'subscribe_failed' }, 200, headers);
}

export default {
  async fetch(request, env) {
    env = env || {};
    const url = new URL(request.url);

    if (url.pathname === '/confirm') {
      return handleConfirm(request, env, url);
    }

    const headers = corsHeaders(request.headers.get('Origin') || '');
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    if (!/^\/+s(\/|$)/.test(url.pathname)) {
      return json({ success: false, error: 'not_found' }, 404, headers);
    }
    if (request.method !== 'POST') {
      return json({ success: false, error: 'method_not_allowed' }, 405, headers);
    }
    return handleSignup(request, env, url, headers);
  },
};
