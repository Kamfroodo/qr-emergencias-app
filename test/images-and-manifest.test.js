/**
 * Imágenes livianas y app instalable:
 * - los fondos se sirven en AVIF/WebP (≈60% menos) con el JPG como respaldo;
 * - un manifiesto con íconos permite "Agregar a pantalla de inicio";
 * - todas las páginas tienen ícono (antes /favicon.ico daba 404).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'manifest-test-secret';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_KEY = '';
process.env.SUPABASE_ANON_KEY = '';

const app = require('../app');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = file => fs.readFileSync(path.join(PUBLIC, file), 'utf8');
const PAGES = fs.readdirSync(PUBLIC).filter(file => file.endsWith('.html'));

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

// Ancho y alto de un PNG (cabecera IHDR).
function pngSize(file) {
  const buffer = fs.readFileSync(path.join(PUBLIC, file));
  assert.equal(buffer.toString('ascii', 1, 4), 'PNG', `${file} is not a PNG`);
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
}

for (const base of ['login-bg', 'escenas-emergencia']) {
  test(`${base}: modern formats exist and are much lighter than the JPG`, () => {
    const jpg = fs.statSync(path.join(PUBLIC, 'img', `${base}.jpg`)).size;
    for (const ext of ['avif', 'webp']) {
      const size = fs.statSync(path.join(PUBLIC, 'img', `${base}.${ext}`)).size;
      assert.ok(size < jpg * 0.55, `${base}.${ext} is ${size} B vs JPG ${jpg} B`);
    }
  });
}

for (const [file, image] of [
  ['login.html', 'login-bg'],
  ['accept-invitation.html', 'escenas-emergencia'],
  ['reset-password.html', 'escenas-emergencia'],
  ['css/dashboard-react.css', 'escenas-emergencia'],
]) {
  test(`${file} serves ${image} as AVIF/WebP with the JPG as fallback`, () => {
    const css = read(file);
    const fallback = css.indexOf(`url('/img/${image}.jpg')`);
    const modern = css.indexOf(`image-set(url('/img/${image}.avif') type('image/avif'), url('/img/${image}.webp') type('image/webp'), url('/img/${image}.jpg') type('image/jpeg'))`);
    assert.ok(fallback !== -1, 'JPG fallback missing');
    assert.ok(modern > fallback, 'image-set must come after the JPG fallback so old browsers keep the JPG');
  });
}

test('modern images are served with their real content type', async () => {
  for (const [file, type] of [['login-bg.avif', 'image/avif'], ['login-bg.webp', 'image/webp']]) {
    const res = await fetch(`${baseUrl}/img/${file}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type, file);
  }
});

test('the web app manifest is served and describes an installable app', async () => {
  const res = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/manifest\+json/);
  const manifest = await res.json();
  assert.equal(manifest.name, 'QR Emergencias');
  assert.ok(manifest.short_name && manifest.short_name.length <= 15);
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'es');
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);

  const bySize = size => manifest.icons.filter(icon => icon.sizes === size);
  assert.ok(bySize('192x192').some(icon => !icon.purpose || icon.purpose === 'any'));
  assert.ok(bySize('512x512').some(icon => !icon.purpose || icon.purpose === 'any'));
  assert.ok(bySize('512x512').some(icon => icon.purpose === 'maskable'));
  for (const icon of manifest.icons) {
    const [w, h] = pngSize(icon.src.replace(/^\//, ''));
    assert.equal(`${w}x${h}`, icon.sizes, `${icon.src} has the declared size`);
  }
});

test('the pages people use link the manifest and the iPhone icon', () => {
  for (const page of ['login.html', 'dashboard.html', 'admin.html']) {
    const html = read(page);
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/, page);
    assert.match(html, /<link rel="apple-touch-icon" href="\/img\/icons\/apple-touch-icon\.png">/, page);
    assert.match(html, /<meta name="theme-color" content="#[0-9a-f]{6}">/i, page);
  }
  assert.deepEqual(pngSize('img/icons/apple-touch-icon.png'), [180, 180]);
});

test('every page has a favicon', () => {
  for (const page of PAGES) {
    assert.match(read(page), /<link rel="icon" href="\/img\/icons\/favicon\.svg" type="image\/svg\+xml">/, page);
  }
});

test('the emergency card is not part of the installable app', () => {
  assert.doesNotMatch(read('emergency.html'), /rel="manifest"/);
});
