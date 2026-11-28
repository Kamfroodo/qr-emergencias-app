/**
 * Las fichas médicas y las páginas privadas no deben aparecer en buscadores,
 * aunque alguien publique un enlace de QR. Solo el login puede indexarse.
 *
 * /emergency no se bloquea en robots.txt a propósito: si el buscador no puede
 * entrar, nunca ve el "noindex" y podría indexar la URL igual.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'noindex-test-secret';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_KEY = '';
process.env.SUPABASE_ANON_KEY = '';

const app = require('../app');

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

const get = url => fetch(baseUrl + url, { redirect: 'manual' });

for (const url of [
  '/emergency.html?token=abc',
  '/emergency/abc',
  '/api/v1/emergency/abc',
  '/sw-emergency.js',
  '/dashboard.html',
  '/admin.html',
  '/accept-invitation.html',
  '/api/auth/me',
  '/no-existe',
]) {
  test(`${url} tells search engines not to index it`, async () => {
    const res = await get(url);
    assert.match(res.headers.get('x-robots-tag') || '', /noindex/);
    assert.match(res.headers.get('x-robots-tag') || '', /nofollow/);
  });
}

test('the login page stays indexable so people can find the service', async () => {
  const res = await get('/login.html');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), null);
});

test('robots.txt exists, keeps crawlers out of the API and lets them see noindex on the card', async () => {
  const res = await get('/robots.txt');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const body = await res.text();
  assert.match(body, /^User-agent: \*$/m);
  assert.match(body, /^Disallow: \/api\/$/m);
  assert.doesNotMatch(body, /^Disallow: \/emergency/m);
});

test('the emergency page also carries a robots meta tag (survives offline copies)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'emergency.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex, nofollow, noarchive">/);
});
