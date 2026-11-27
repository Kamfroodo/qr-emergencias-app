/**
 * La ficha de emergencia debe abrir sin señal si este teléfono ya la abrió antes:
 * un service worker guarda solo la "carcasa" (HTML y JS), nunca datos médicos.
 * Los datos siguen en la copia local con vencimiento (emergency-cache.js).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const SW_PATH = path.join(__dirname, '..', 'public', 'sw-emergency.js');
const ORIGIN = 'https://qr.example';

// Cache Storage mínimo en memoria (open, keys, delete, match; cache.put/match/addAll).
function createCaches(fetchImpl) {
  const stores = new Map();
  const keyOf = (req, ignoreSearch) => {
    const url = new URL(typeof req === 'string' ? req : req.url, ORIGIN);
    return ignoreSearch ? url.origin + url.pathname : url.href;
  };
  const openStore = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      async put(req, res) { map.set(keyOf(req), res); },
      async match(req, opts = {}) {
        const wanted = keyOf(req, opts.ignoreSearch);
        for (const [key, res] of map) {
          const candidate = opts.ignoreSearch ? keyOf(key, true) : key;
          if (candidate === wanted) return res.clone();
        }
        return undefined;
      },
      async addAll(urls) {
        for (const url of urls) {
          const res = await fetchImpl(new Request(new URL(url, ORIGIN)));
          if (!res.ok) throw new TypeError('addAll failed for ' + url);
          map.set(keyOf(url), res);
        }
      },
      urls: () => [...map.keys()],
    };
  };
  return {
    stores,
    async open(name) { return openStore(name); },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match(req, opts) {
      for (const name of stores.keys()) {
        const hit = await openStore(name).match(req, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };
}

function loadWorker({ online = true } = {}) {
  const state = { online, fetched: [] };
  const fetchImpl = async request => {
    state.fetched.push(request.url);
    if (!state.online) throw new TypeError('Failed to fetch');
    return new Response('net:' + new URL(request.url).pathname, { status: 200 });
  };
  const caches = createCaches(fetchImpl);
  const listeners = {};
  const self = {
    location: new URL(ORIGIN + '/sw-emergency.js'),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const context = vm.createContext({ self, caches, fetch: fetchImpl, URL, Request, Response, Promise, console, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(SW_PATH, 'utf8'), context);

  async function dispatch(type, extra = {}) {
    let waited;
    let responded;
    const event = {
      ...extra,
      waitUntil: p => { waited = p; },
      respondWith: p => { responded = p; },
    };
    listeners[type](event);
    if (waited) await waited;
    return responded ? await responded : undefined;
  }

  const navigate = (url, mode = 'navigate') => dispatch('fetch', {
    request: { url: new URL(url, ORIGIN).href, method: 'GET', mode },
  });

  return { state, caches, dispatch, navigate };
}

test('install stores the emergency page shell (HTML and scripts)', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');
  const [name] = await sw.caches.keys();
  const urls = (await sw.caches.open(name)).urls().map(u => new URL(u).pathname).sort();
  assert.deepEqual(urls, ['/emergency.html', '/js/emergency-cache.js', '/js/emergency.js']);
});

test('without signal, a reopened card URL is served from the stored shell', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');
  sw.state.online = false;

  const res = await sw.navigate('/emergency.html?token=abc123');
  assert.equal(await res.text(), 'net:/emergency.html');
});

test('the friendly /emergency/:token link also opens offline', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');
  sw.state.online = false;

  const res = await sw.navigate('/emergency/abc123');
  assert.equal(await res.text(), 'net:/emergency.html');
});

test('with signal the network wins, so page updates reach the phone', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');
  sw.state.fetched.length = 0;

  const res = await sw.navigate('/js/emergency.js', 'no-cors');
  assert.equal(await res.text(), 'net:/js/emergency.js');
  assert.ok(sw.state.fetched.some(u => u.endsWith('/js/emergency.js')));
});

test('medical data requests are never intercepted or cached by the worker', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');

  const res = await sw.navigate('/api/v1/emergency/abc123', 'cors');
  assert.equal(res, undefined, 'the API must go straight to the network');
  for (const name of await sw.caches.keys()) {
    const urls = (await sw.caches.open(name)).urls();
    assert.ok(urls.every(u => !u.includes('/api/')), 'no API response may be stored');
  }
});

test('non-GET requests and other pages are left alone', async () => {
  const sw = loadWorker();
  await sw.dispatch('install');

  const post = await sw.dispatch('fetch', { request: { url: ORIGIN + '/emergency.html', method: 'POST', mode: 'navigate' } });
  assert.equal(post, undefined);
  assert.equal(await sw.navigate('/dashboard.html'), undefined);
});

test('activate removes shells from older versions', async () => {
  const sw = loadWorker();
  await (await sw.caches.open('emergency-shell-v0')).put(ORIGIN + '/emergency.html', new Response('old'));
  await (await sw.caches.open('unrelated-cache')).put(ORIGIN + '/x', new Response('x'));
  await sw.dispatch('install');
  await sw.dispatch('activate');

  const names = await sw.caches.keys();
  assert.ok(!names.includes('emergency-shell-v0'));
  assert.ok(names.includes('unrelated-cache'), 'caches of other features are not touched');
});

test('the emergency page registers the worker scoped to the card only', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'emergency.js'), 'utf8');
  assert.match(js, /serviceWorker\.register\(\s*'\/sw-emergency\.js'\s*,\s*\{\s*scope:\s*'\/emergency'\s*\}/);
});

test('the page reads the token from /emergency/:token when there is no query string', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'emergency.js'), 'utf8');
  assert.match(js, /pathname\.match\(/);
});
