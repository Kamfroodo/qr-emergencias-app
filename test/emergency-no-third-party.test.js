/**
 * La ficha de emergencia no carga nada de terceros: ni fuentes, ni estilos,
 * ni scripts. Así no se filtra la IP de quien escanea (paramédico, testigo) y
 * la página no espera a otro servidor cuando la señal es mala.
 * (Las fotos del paciente vienen de Supabase vía URL firmada desde la API.)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'emergency.html'), 'utf8');

test('the emergency page loads no external fonts, styles, scripts or images', () => {
  const external = [...html.matchAll(/<(link|script|img|iframe|source)\b[^>]*\b(?:href|src)\s*=\s*["']?(?:https?:)?\/\//gi)]
    .map(match => match[0]);
  assert.deepEqual(external, []);
  assert.doesNotMatch(html, /@import\s+url\(\s*["']?(?:https?:)?\/\//i);
  assert.doesNotMatch(html, /fonts\.(googleapis|gstatic)\.com/);
});

test('the emergency page uses the phone\'s own fonts', () => {
  assert.doesNotMatch(html, /font-family:\s*['"]?Inter/);
  assert.match(html, /font-family:\s*system-ui/);
});
