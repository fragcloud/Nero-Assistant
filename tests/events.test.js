'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateEvent } = require('../server/events');

test('UI text events reject empty and oversized messages', () => {
  assert.equal(validateEvent('text', { text: 'hello' }, 'in').ok, true);
  assert.equal(validateEvent('text', { text: '' }, 'in').ok, false);
  assert.equal(validateEvent('text', { text: 'x'.repeat(32_001) }, 'in').ok, false);
});
