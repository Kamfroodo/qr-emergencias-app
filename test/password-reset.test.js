/**
 * Restablecer contraseña con un enlace que genera el administrador (igual que
 * las invitaciones): de un solo uso, vence en 24 h, solo se guarda su hash, y al
 * usarlo se cierran todas las sesiones abiertas con la contraseña anterior.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'password-reset-test-secret';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_KEY = '';
process.env.SUPABASE_ANON_KEY = '';

const app = require('../app');
const { createLocalUserForTests, expirePasswordResetsForTests } = require('../auth');

const OLD_PASSWORD = 'secure-test-password';
const NEW_PASSWORD = 'otra-clave-muy-segura-123';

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

async function request(urlPath, { method = 'GET', body, token } = {}) {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'X-Auth-Mode': 'bearer',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { response, body: await response.json() };
}

async function login(email, password = OLD_PASSWORD) {
  return request('/api/auth/login', { method: 'POST', body: { email, password } });
}

async function setup() {
  const suffix = randomUUID();
  const admin = await createLocalUserForTests({ email: `admin-${suffix}@example.com`, password: OLD_PASSWORD, fullName: 'Admin', role: 'admin' });
  const user = await createLocalUserForTests({ email: `user-${suffix}@example.com`, password: OLD_PASSWORD, fullName: 'Usuaria' });
  const adminToken = (await login(admin.email)).body.token;
  const userToken = (await login(user.email)).body.token;
  return { admin, user, adminToken, userToken };
}

const tokenFrom = resetUrl => new URL(resetUrl).searchParams.get('token');

async function createLink(adminToken, userId) {
  return request(`/api/auth/admin/users/${userId}/password-reset`, { method: 'POST', token: adminToken });
}

test('only an admin can generate a reset link', async () => {
  const { user, userToken } = await setup();
  assert.equal((await request(`/api/auth/admin/users/${user.id}/password-reset`, { method: 'POST' })).response.status, 401);
  assert.equal((await createLink(userToken, user.id)).response.status, 403);
});

test('the admin gets a one-time link that expires in 24 hours', async () => {
  const { user, adminToken } = await setup();
  const { response, body } = await createLink(adminToken, user.id);
  assert.equal(response.status, 201);
  const url = new URL(body.resetUrl);
  assert.equal(url.pathname, '/reset-password.html');
  assert.match(tokenFrom(body.resetUrl), /^[A-Za-z0-9_-]{43}$/);
  const hours = (new Date(body.expiresAt).getTime() - Date.now()) / 3600000;
  assert.ok(hours > 23.9 && hours <= 24, `expires in ${hours} h`);
  assert.equal(JSON.stringify(body).includes('hash'), false, 'the stored hash is never returned');
});

test('unknown or malformed accounts are rejected', async () => {
  const { adminToken } = await setup();
  assert.equal((await createLink(adminToken, 'no-es-un-id')).response.status, 400);
  assert.equal((await createLink(adminToken, randomUUID())).response.status, 404);
});

test('the link shows whose password is being reset', async () => {
  const { user, adminToken } = await setup();
  const token = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);

  const { response, body } = await request(`/api/auth/password-reset/${token}`);
  assert.equal(response.status, 200);
  assert.equal(body.email, user.email);
  assert.ok(body.expiresAt);

  assert.equal((await request('/api/auth/password-reset/corto')).response.status, 400);
  assert.equal((await request(`/api/auth/password-reset/${'A'.repeat(43)}`)).response.status, 410);
});

test('using the link changes the password: the old one stops working and the new one works', async () => {
  const { user, adminToken } = await setup();
  const token = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);

  const short = await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: 'corta' } });
  assert.equal(short.response.status, 400);

  const done = await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: NEW_PASSWORD } });
  assert.equal(done.response.status, 200);
  assert.equal(done.body.email, user.email);

  assert.equal((await login(user.email, OLD_PASSWORD)).response.status, 401);
  assert.equal((await login(user.email, NEW_PASSWORD)).response.status, 200);
});

test('a link works only once', async () => {
  const { user, adminToken } = await setup();
  const token = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);
  await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: NEW_PASSWORD } });

  const again = await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: 'tercera-clave-segura-99' } });
  assert.equal(again.response.status, 410);
  assert.equal((await request(`/api/auth/password-reset/${token}`)).response.status, 410);
  assert.equal((await login(user.email, NEW_PASSWORD)).response.status, 200);
});

test('generating a new link cancels the previous one', async () => {
  const { user, adminToken } = await setup();
  const first = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);
  const second = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);

  assert.equal((await request(`/api/auth/password-reset/${first}`)).response.status, 410);
  assert.equal((await request(`/api/auth/password-reset/${second}`)).response.status, 200);
});

test('expired links cannot be used', async () => {
  const { user, adminToken } = await setup();
  const token = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);
  expirePasswordResetsForTests(user.id);

  assert.equal((await request(`/api/auth/password-reset/${token}`)).response.status, 410);
  const done = await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: NEW_PASSWORD } });
  assert.equal(done.response.status, 410);
  assert.equal((await login(user.email, OLD_PASSWORD)).response.status, 200);
});

test('sessions opened before the reset are closed; new ones work', async () => {
  const { user, adminToken, userToken } = await setup();
  assert.equal((await request('/api/auth/me', { token: userToken })).response.status, 200);

  const token = tokenFrom((await createLink(adminToken, user.id)).body.resetUrl);
  await request('/api/auth/password-reset/complete', { method: 'POST', body: { token, password: NEW_PASSWORD } });

  const old = await request('/api/auth/me', { token: userToken });
  assert.equal(old.response.status, 401);
  assert.equal(old.body.code, 'SESSION_REVOKED');

  const fresh = (await login(user.email, NEW_PASSWORD)).body.token;
  assert.equal((await request('/api/auth/me', { token: fresh })).response.status, 200);
  assert.equal((await request('/api/auth/me', { token: adminToken })).response.status, 200, 'other accounts keep their sessions');
});

test('generating a reset link is recorded in the access log', async () => {
  const { user, admin, adminToken } = await setup();
  await createLink(adminToken, user.id);
  const { body } = await request(`/api/admin/access-logs?ownerId=${user.id}`, { token: adminToken });
  const entry = body.find(row => row.event === 'admin_password_reset_link');
  assert.ok(entry, 'expected an admin_password_reset_link entry');
  assert.equal(entry.actorUserId, admin.id);
});

test('the reset page has no inline scripts and removes the token from the address bar', async () => {
  const page = await fetch(`${baseUrl}/reset-password.html`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<script src="\/js\/reset-password\.js"><\/script>/);
  assert.doesNotMatch(html, /<script>(?!<\/script>)/);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reset-password.js'), 'utf8');
  assert.match(js, /history\.replaceState\(/);
});

test('the login page tells people how to recover access', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'login.html'), 'utf8');
  assert.match(html, /¿Olvidaste tu contraseña\?/);
});

test('the admin panel offers a reset-link action for each account', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin.js'), 'utf8');
  assert.match(js, /\/password-reset`/);
  assert.match(js, /Restablecer contraseña/);
});
