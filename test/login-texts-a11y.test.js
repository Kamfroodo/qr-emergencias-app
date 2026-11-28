/**
 * Login en lenguaje simple y usable con lector de pantalla:
 * - sin jerga técnica (JWT, bcrypt) en el texto que ve el usuario;
 * - los emojis decorativos no se leen en voz alta;
 * - el botón de mostrar contraseña anuncia su estado real.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'login.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');

// Solo el contenido visible: sin <style>, <script> ni comentarios.
const body = html.slice(html.indexOf('<body'))
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<!--[\s\S]*?-->/g, '');
const visibleText = body.replace(/<[^>]+>/g, ' ');

test('the login page speaks plainly: no JWT or bcrypt jargon', () => {
  assert.doesNotMatch(visibleText, /JWT|bcrypt/i);
});

test('decorative emoji are hidden from screen readers', () => {
  const emoji = /\p{Extended_Pictographic}/u;
  for (const match of body.matchAll(/<(span|div)\b([^>]*)>([^<]*)<\/\1>/g)) {
    const [whole, , attrs, text] = match;
    if (emoji.test(text)) {
      assert.match(attrs, /aria-hidden="true"/, `emoji without aria-hidden: ${whole.trim()}`);
    }
  }
  // Ningún texto de botón o enlace mezcla emoji fuera de un span oculto.
  assert.doesNotMatch(body, /<span class="btn-text">\s*\p{Extended_Pictographic}/u);
});

test('the show-password button announces whether the password is visible', () => {
  assert.match(html, /data-password-toggle="loginPassword"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*data-password-toggle="loginPassword"/);
  assert.match(js, /setAttribute\('aria-pressed'/);
  assert.match(js, /Ocultar contraseña/);
});

test('alert and toast icons are not read aloud', () => {
  assert.match(js, /iconSpan\.setAttribute\('aria-hidden', 'true'\)/);
});

test('the submit button tells assistive tech it is busy while logging in', () => {
  assert.match(js, /setAttribute\('aria-busy'/);
});
