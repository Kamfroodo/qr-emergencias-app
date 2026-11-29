/**
 * Conteos con singular/plural correcto en el panel ("1 alergia", no "1 alergias").
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const countLabel = require('../src/countLabel');

test('uses the singular only for exactly one', () => {
  assert.equal(countLabel(1, 'alergia', 'alergias'), '1 alergia');
  assert.equal(countLabel(0, 'alergia', 'alergias'), '0 alergias');
  assert.equal(countLabel(2, 'afección', 'afecciones'), '2 afecciones');
  assert.equal(countLabel(1, 'afección', 'afecciones'), '1 afección');
});

test('missing or invalid counts read as zero', () => {
  assert.equal(countLabel(undefined, 'ficha', 'fichas'), '0 fichas');
  assert.equal(countLabel(null, 'ficha', 'fichas'), '0 fichas');
  assert.equal(countLabel('3', 'ficha', 'fichas'), '3 fichas');
  assert.equal(countLabel('x', 'ficha', 'fichas'), '0 fichas');
});

test('the profile card uses it for allergies and conditions', () => {
  const jsx = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.jsx'), 'utf8');
  assert.match(jsx, /countLabel\(profile\.allergiesCount, 'alergia', 'alergias'\)/);
  assert.match(jsx, /countLabel\(profile\.conditionsCount, 'afección', 'afecciones'\)/);
  assert.doesNotMatch(jsx, /\} alergias ·/);
});
