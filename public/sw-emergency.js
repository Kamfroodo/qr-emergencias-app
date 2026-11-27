/**
 * sw-emergency.js - Permite reabrir la ficha de emergencia sin señal en un
 * teléfono que ya la abrió antes (paramédico que pierde cobertura y recarga).
 *
 * Solo guarda la "carcasa" de la página (HTML y scripts), que no contiene datos
 * de nadie. Los datos médicos NO pasan por aquí: /api/ va siempre directo a la
 * red y su copia temporal la maneja js/emergency-cache.js (vence a las 12 h y se
 * borra si la ficha se pausa, se elimina o se regenera el QR).
 *
 * Estrategia: primero la red (así las actualizaciones llegan siempre); si no hay
 * señal o la red tarda demasiado, la copia guardada.
 */
const CACHE_PREFIX = 'emergency-shell-';
const CACHE_NAME = CACHE_PREFIX + 'v1';
const SHELL = ['/emergency.html', '/js/emergency-cache.js', '/js/emergency.js'];
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(names
        .filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map(name => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

// Qué copia de la carcasa corresponde a la petición, o null si no es asunto nuestro.
function shellPathFor(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (SHELL.includes(url.pathname)) return url.pathname;
  // Enlace amigable /emergency/:token: sin red, abre la misma página.
  if (request.mode === 'navigate' && /^\/emergency\/[^/]+$/.test(url.pathname)) return '/emergency.html';
  return null;
}

self.addEventListener('fetch', event => {
  const shellPath = shellPathFor(event.request);
  if (!shellPath) return;
  event.respondWith(networkFirst(event.request, shellPath));
});

async function networkFirst(request, shellPath) {
  const cache = await caches.open(CACHE_NAME);
  const network = fetch(request).then(response => {
    // Solo se guarda la carcasa misma (no redirecciones ni errores).
    const url = new URL(request.url);
    if (response && response.ok && !response.redirected && url.pathname === shellPath) {
      cache.put(shellPath, response.clone());
    }
    return response;
  });

  const cached = await cache.match(shellPath, { ignoreSearch: true });
  if (!cached) return network;

  // Con copia disponible, no esperar indefinidamente a una red débil.
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(cached), NETWORK_TIMEOUT_MS); });
  try {
    return await Promise.race([network, timeout]);
  } catch {
    return cached;
  } finally {
    clearTimeout(timer);
  }
}

