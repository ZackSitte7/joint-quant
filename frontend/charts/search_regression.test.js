const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

test('contract search uses its dedicated input after other inputs are added', () => {
  assert.match(html, /class="contract-search-input"/);
  assert.match(html, /q\('\.contract-search-input'\)\.focus\(\)/);
  assert.match(html, /q\('\.contract-search-input'\)\.onkeydown/);
  assert.match(html, /input=q\('\.contract-search-input'\)\.value\.trim\(\)/);
  assert.doesNotMatch(html, /q\('input'\)/);
});
