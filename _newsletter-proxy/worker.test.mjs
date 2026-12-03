// Unit tests for worker.js with fetch mocked. Run: node --test _newsletter-proxy/
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';

const ENV = { RESEND_API_KEY: 're_test', TURNSTILE_SECRET: 'ts_test', CONFIRM_SECRET: 'c'.repeat(64) };
const API = 'https://api.headroomstudio.dev';
const SITE_ORIGIN = 'https://headroomstudio.dev';

let calls;
let routes;
const realNow = Date.now;

beforeEach(() => {
  calls = [];
  routes = [];
  Date.now = realNow;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = init.method || 'GET';
    const call = { url, method, headers: init.headers || {}, body: init.body };
    calls.push(call);
    for (const r of routes) {
      if (r.method === method && r.match(url)) return r.respond(call);
    }
    if (url.includes('turnstile')) return Response.json({ success: true, action: 'subscribe' });
    throw new Error('unexpected fetch ' + method + ' ' + url);
  };
});

function on(method, match, respond) {
  routes.push({ method, match: typeof match === 'string' ? (u) => u === match : match, respond });
}

function signup(email, extra = {}, path = '/s/main', origin = SITE_ORIGIN) {
  const body = new URLSearchParams({ email, 'cf-turnstile-response': 'tok', hp_url: '', ...extra });
  return worker.fetch(new Request(API + path, { method: 'POST', body, headers: { Origin: origin } }), ENV);
}

const resendCalls = () => calls.filter((c) => c.url.startsWith('https://api.resend.com'));

async function signupAndGetLink(email) {
  on('POST', 'https://api.resend.com/emails', () => Response.json({ id: 'e1' }));
  const r = await signup(email);
  assert.deepEqual(await r.json(), { success: true });
  const sent = resendCalls().find((c) => c.url.endsWith('/emails'));
  const msg = JSON.parse(sent.body);
  const link = msg.text.match(/https:\/\/\S+\/confirm\?t=\S+/)[0];
  calls = [];
  routes = [];
  return { link, msg, sent };
}

function confirmPost(token, origin = API) {
  const body = new URLSearchParams({ t: token });
  return worker.fetch(new Request(API + '/confirm', { method: 'POST', body, headers: { Origin: origin } }), ENV);
}

test('preflight answers 204 with CORS', async () => {
  const r = await worker.fetch(new Request(API + '/s/main', { method: 'OPTIONS', headers: { Origin: SITE_ORIGIN } }), ENV);
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), SITE_ORIGIN);
});

test('missing secrets -> not_configured', async () => {
  const body = new URLSearchParams({ email: 'a@b.co' });
  const r = await worker.fetch(new Request(API + '/s/main', { method: 'POST', body }), { TURNSTILE_SECRET: 'x' });
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, 'not_configured');
});

test('unknown list is rejected', async () => {
  const r = await signup('a@b.co', {}, '/s/other');
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

test('foreign origin is rejected', async () => {
  const r = await signup('a@b.co', {}, '/s/main', 'https://evil.example');
  assert.equal(r.status, 403);
});

test('honeypot fakes success and calls nothing', async () => {
  const r = await signup('bot@b.co', { hp_url: 'x' });
  assert.deepEqual(await r.json(), { success: true });
  assert.equal(calls.length, 0);
});

test('failed Turnstile sends no email', async () => {
  on('POST', (u) => u.includes('turnstile'), () => Response.json({ success: false }));
  const r = await signup('a@b.co');
  assert.equal(r.status, 403);
  assert.equal(resendCalls().length, 0);
});

test('signup sends one confirmation email and creates no contact', async () => {
  const { msg, sent, link } = await signupAndGetLink('Someone@Example.com');
  assert.deepEqual(msg.to, ['someone@example.com']);
  assert.equal(msg.from, 'Headroom Studio <news@headroomstudio.dev>');
  assert.equal(msg.reply_to, 'hello@headroomstudio.dev');
  assert.ok(sent.headers['Idempotency-Key'].startsWith('newsletter-confirm/'));
  assert.ok(link.startsWith(API + '/confirm?t='));
  assert.ok(msg.html.includes('Confirm subscription'));
  assert.ok(!/[–—]/.test(msg.html + msg.text + msg.subject), 'no en or em dashes');
});

test('all three list paths send the same email', async () => {
  for (const p of ['/s/main', '/s/lyra', '/s/audita', '/s']) {
    on('POST', 'https://api.resend.com/emails', () => Response.json({ id: 'e' }));
    const r = await signup('x@y.co', {}, p);
    assert.deepEqual(await r.json(), { success: true }, p);
  }
});

test('two signups in the same hour reuse the idempotency key and payload', async () => {
  const a = await signupAndGetLink('x@y.co');
  const b = await signupAndGetLink('x@y.co');
  assert.equal(a.sent.headers['Idempotency-Key'], b.sent.headers['Idempotency-Key']);
  assert.equal(a.sent.body, b.sent.body);
});

test('Resend failure reports subscribe_failed', async () => {
  on('POST', 'https://api.resend.com/emails', () => Response.json({ message: 'x' }, { status: 422 }));
  const r = await signup('x@y.co');
  assert.equal((await r.json()).error, 'subscribe_failed');
});

test('GET /confirm renders a button and never subscribes', async () => {
  const { link } = await signupAndGetLink('x@y.co');
  const r = await worker.fetch(new Request(link), ENV);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.ok(html.includes('x@y.co'));
  assert.ok(html.includes('<form method="post" action="/confirm">'));
  assert.equal(r.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(calls.length, 0);
  assert.ok(!/[–—]/.test(html), 'no en or em dashes');
});

test('POST /confirm creates a new contact in the segment', async () => {
  const { link } = await signupAndGetLink('new@y.co');
  const token = new URL(link).searchParams.get('t');
  on('GET', 'https://api.resend.com/contacts/new%40y.co', () => Response.json({ message: 'not found' }, { status: 404 }));
  on('POST', 'https://api.resend.com/contacts', () => Response.json({ id: 'c1' }, { status: 201 }));
  const r = await confirmPost(token);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes("You're subscribed"));
  const create = JSON.parse(calls.find((c) => c.method === 'POST' && c.url.endsWith('/contacts')).body);
  assert.equal(create.email, 'new@y.co');
  assert.equal(create.unsubscribed, false);
  assert.equal(create.segments.length, 1);
});

test('POST /confirm re-subscribes an existing contact and adds the segment', async () => {
  const { link } = await signupAndGetLink('old@y.co');
  const token = new URL(link).searchParams.get('t');
  const base = 'https://api.resend.com/contacts/old%40y.co';
  on('GET', base, () => Response.json({ id: 'c2', email: 'old@y.co', unsubscribed: true }));
  on('PATCH', base, () => Response.json({ id: 'c2' }));
  on('GET', base + '/segments', () => Response.json({ object: 'list', data: [] }));
  on('POST', (u) => u.startsWith(base + '/segments/'), () => Response.json({ id: 's' }, { status: 201 }));
  const r = await confirmPost(token);
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'PATCH', 'GET', 'POST']);
  assert.deepEqual(JSON.parse(calls[1].body), { unsubscribed: false });
});

test('POST /confirm on a contact already in the segment changes nothing', async () => {
  const { link } = await signupAndGetLink('in@y.co');
  const token = new URL(link).searchParams.get('t');
  const base = 'https://api.resend.com/contacts/in%40y.co';
  on('GET', base, () => Response.json({ id: 'c3', unsubscribed: false }));
  on('GET', base + '/segments', () => Response.json({ data: [{ id: 'e0ca6b45-a034-4431-8160-d8e4225d71b9' }] }));
  const r = await confirmPost(token);
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET']);
});

test('POST /confirm from another origin is refused', async () => {
  const { link } = await signupAndGetLink('x@y.co');
  const r = await confirmPost(new URL(link).searchParams.get('t'), 'https://evil.example');
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

test('POST /confirm with Origin null (no-referrer page) is accepted', async () => {
  const { link } = await signupAndGetLink('nul@y.co');
  on('GET', 'https://api.resend.com/contacts/nul%40y.co', () => Response.json({}, { status: 404 }));
  on('POST', 'https://api.resend.com/contacts', () => Response.json({ id: 'c' }, { status: 201 }));
  const r = await confirmPost(new URL(link).searchParams.get('t'), 'null');
  assert.equal(r.status, 200);
});

test('tampered token is refused', async () => {
  const { link } = await signupAndGetLink('x@y.co');
  const t = new URL(link).searchParams.get('t').split('.');
  t[1] = Buffer.from('victim@y.co').toString('base64url');
  const r = await confirmPost(t.join('.'));
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

test('expired token shows the expired page', async () => {
  const { link } = await signupAndGetLink('x@y.co');
  Date.now = () => realNow() + 9 * 86400 * 1000;
  const r = await worker.fetch(new Request(link), ENV);
  assert.equal(r.status, 410);
  const p = await confirmPost(new URL(link).searchParams.get('t'));
  assert.equal(p.status, 410);
  assert.equal(calls.length, 0);
});

test('Resend failure on confirm shows the retry page', async () => {
  const { link } = await signupAndGetLink('x@y.co');
  on('GET', (u) => u.includes('/contacts/'), () => Response.json({}, { status: 500 }));
  const r = await confirmPost(new URL(link).searchParams.get('t'));
  assert.equal(r.status, 502);
});
