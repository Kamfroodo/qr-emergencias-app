/**
 * Endurecimiento de seguridad de datos:
 *  - Login: una cuenta suspendida no se distingue de una inexistente sin la contraseña.
 *  - Las respuestas con datos médicos llevan Cache-Control: no-store.
 *  - Los tokens firmados con otro algoritmo (p. ej. "none") se rechazan.
 *  - Los campos de la ficha tienen tope de tamaño.
 */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'seguridad-datos-test-secret';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_KEY = '';
process.env.SUPABASE_ANON_KEY = '';

const app = require('../app');
const { createLocalUserForTests } = require('../auth');

const PASSWORD = 'clave-segura-de-prueba';
const ACTIVE = `activa-${randomUUID()}@example.com`;
const SUSPENDED = `suspendida-${randomUUID()}@example.com`;
const CSRF = { 'X-Requested-With': 'fetch' };

let server;
let baseUrl;
let bearer;

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { response, body: await response.json().catch(() => null) };
}

const login = (email, password) => call('/api/auth/login', { method: 'POST', body: { email, password }, headers: CSRF });

before(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  await createLocalUserForTests({ email: ACTIVE, password: PASSWORD, fullName: 'Activa' });
  await createLocalUserForTests({ email: SUSPENDED, password: PASSWORD, fullName: 'Suspendida', isActive: false });
  const res = await call('/api/auth/login', { method: 'POST', body: { email: ACTIVE, password: PASSWORD }, headers: { 'X-Auth-Mode': 'bearer' } });
  bearer = { Authorization: `Bearer ${res.body.token}` };
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('login: wrong password on a suspended account looks like any other bad login', async () => {
  const suspended = await login(SUSPENDED, 'contraseña-equivocada-123');
  const unknown = await login(`nadie-${randomUUID()}@example.com`, 'contraseña-equivocada-123');
  assert.equal(suspended.response.status, 401);
  assert.equal(unknown.response.status, 401);
  assert.deepEqual(suspended.body, unknown.body);
});

test('login: the suspension is only revealed with the right password', async () => {
  const res = await login(SUSPENDED, PASSWORD);
  assert.equal(res.response.status, 403);
  assert.equal(res.body.code, 'ACCOUNT_SUSPENDED');
});

test('medical and session responses are never cacheable', async () => {
  const list = await call('/api/profiles', { headers: bearer });
  assert.equal(list.response.headers.get('cache-control'), 'no-store');

  const created = await call('/api/profiles', { method: 'POST', body: { fullName: 'Cache', bloodType: 'O+' }, headers: bearer });
  assert.equal(created.response.status, 201);
  const scan = await call(`/api/v1/emergency/${created.body.public_token}`);
  assert.equal(scan.response.status, 200);
  assert.equal(scan.response.headers.get('cache-control'), 'no-store');

  const me = await call('/api/auth/me', { headers: bearer });
  assert.equal(me.response.headers.get('cache-control'), 'no-store');
});

test('a token signed with the "none" algorithm is rejected', async () => {
  const payload = { userId: randomUUID(), email: ACTIVE, role: 'admin' };
  const forged = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.`;
  const res = await call('/api/auth/me', { headers: { Authorization: `Bearer ${forged}` } });
  assert.ok([401, 403].includes(res.response.status));

  const hs512 = jwt.sign(payload, process.env.JWT_SECRET, { algorithm: 'HS512' });
  const other = await call('/api/auth/me', { headers: { Authorization: `Bearer ${hs512}` } });
  assert.ok([401, 403].includes(other.response.status), 'solo se acepta HS256');
});

test('profile fields have a size cap on create and update', async () => {
  const tooLong = await call('/api/profiles', { method: 'POST', body: { fullName: 'A'.repeat(201), bloodType: 'O+' }, headers: bearer });
  assert.equal(tooLong.response.status, 400);
  assert.equal(tooLong.body.code, 'FIELD_TOO_LONG');

  const hugeNotes = await call('/api/profiles', { method: 'POST', body: { fullName: 'Notas', bloodType: 'O+', medicalNotes: 'x'.repeat(5001) }, headers: bearer });
  assert.equal(hugeNotes.response.status, 400);

  const manyItems = await call('/api/profiles', { method: 'POST', body: { fullName: 'Lista', bloodType: 'O+', allergies: Array(51).fill('polen') }, headers: bearer });
  assert.equal(manyItems.response.status, 400);

  const ok = await call('/api/profiles', { method: 'POST', body: { fullName: 'Normal', bloodType: 'O+', medicalNotes: 'x'.repeat(5000), allergies: Array(50).fill('polen') }, headers: bearer });
  assert.equal(ok.response.status, 201);

  const update = await call(`/api/profiles/${ok.body.id}`, { method: 'PUT', body: { medicalNotes: 'y'.repeat(5001) }, headers: bearer });
  assert.equal(update.response.status, 400);
});

test('logout invalidates the token on the server, not just the cookie', async () => {
  const email = `logout-${randomUUID()}@example.com`;
  await createLocalUserForTests({ email, password: PASSWORD, fullName: 'Logout' });
  const asBearer = await call('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD }, headers: { 'X-Auth-Mode': 'bearer' } });
  const copied = { Authorization: `Bearer ${asBearer.body.token}` };
  assert.equal((await call('/api/auth/me', { headers: copied })).response.status, 200);

  const out = await call('/api/auth/logout', { method: 'POST', headers: { ...CSRF, ...copied } });
  assert.equal(out.response.status, 200);
  assert.equal(out.body.sessionsRevoked, true);

  // El token copiado ya no sirve, aunque no haya vencido.
  const after = await call('/api/auth/me', { headers: copied });
  assert.equal(after.response.status, 401);
  assert.equal(after.body.code, 'SESSION_REVOKED');

  // Y se puede volver a iniciar sesión con normalidad.
  const again = await call('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD }, headers: { 'X-Auth-Mode': 'bearer' } });
  assert.equal(again.response.status, 200);
  assert.equal((await call('/api/auth/me', { headers: { Authorization: `Bearer ${again.body.token}` } })).response.status, 200);
});

test('logout without a valid token revokes nothing and still succeeds', async () => {
  const noToken = await call('/api/auth/logout', { method: 'POST', headers: CSRF });
  assert.equal(noToken.response.status, 200);
  assert.equal(noToken.body.sessionsRevoked, false);

  const forged = jwt.sign({ userId: randomUUID(), pwc: 0 }, 'otra-clave');
  const bad = await call('/api/auth/logout', { method: 'POST', headers: { ...CSRF, Authorization: `Bearer ${forged}` } });
  assert.equal(bad.response.status, 200);
  assert.equal(bad.body.sessionsRevoked, false);

  // El token del usuario activo sigue valiendo: nadie ajeno pudo cerrar su sesión.
  assert.equal((await call('/api/auth/me', { headers: bearer })).response.status, 200);
});
