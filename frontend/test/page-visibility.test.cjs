const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, filename);
const { PAGES, canOpenPage, firstAvailablePage, parseVisibility } = require('../src/utils/pageRegistry.ts');
const pages = Object.fromEntries(PAGES.map(page => [page.key, true]));
test('all frontend page keys are validated by the backend', () => {
  const backend = fs.readFileSync('../backend/src/enterprise/page-visibility.ts', 'utf8').split('] as const')[0];
  const keys = [...backend.matchAll(/'(\/[^']+)'/g)].map(match => match[1]);
  assert.deepEqual(PAGES.map(page => page.key).sort(), keys.sort());
  assert.equal(new Set(keys).size, keys.length);
});
test('hidden pages cannot be opened through direct URLs, case variants, or query strings', () => {
  for (const path of ['/quality', '/QUALITY/', '/quality?batch=123', '/quality#details']) {
    assert.equal(canOpenPage(path, 'ADMIN', { ...pages, '/quality': false }), false);
  }
  assert.equal(canOpenPage('/quality', 'ADMIN', pages), true);
  assert.equal(canOpenPage('/trace/events', 'ADMIN', { ...pages, '/trace/events': false }), false);
});
test('SHOW preserves role limits and superadmin retains recovery access', () => {
  assert.equal(canOpenPage('/admin/users', 'OPERATOR', pages), false);
  assert.equal(canOpenPage('/reports', 'OPERATOR', pages), false);
  assert.equal(canOpenPage('/admin/users', 'ADMIN', pages), true);
  assert.equal(canOpenPage('/super-admin', 'SUPER_ADMIN', {}), true);
  assert.equal(canOpenPage('/unknown', 'ADMIN', pages), false);
});
test('login and group defaults resolve to an available page without loops', () => {
  assert.equal(firstAvailablePage('OPERATOR', pages), '/operator');
  assert.equal(firstAvailablePage('ADMIN', { ...pages, '/dashboard': false }), '/monitoring');
  assert.equal(firstAvailablePage('ADMIN', { ...pages, '/admin/material': false }, '/admin/'), '/admin/equipment');
  assert.equal(firstAvailablePage('OPERATOR', pages, '/admin/'), undefined);
  assert.equal(firstAvailablePage('ADMIN', {}), undefined);
});
test('missing or wrong-plant responses fail closed', () => {
  for (const data of [null, {}, { plantId: 'b', pages }, { plantId: 'a', pages: {} }, { plantId: 'a', pages: { ...pages, '/quality': 'true' } }]) {
    assert.throws(() => parseVisibility(data, 'a'));
  }
  assert.deepEqual(parseVisibility({ plantId: 'a', pages }, 'a'), pages);
});
