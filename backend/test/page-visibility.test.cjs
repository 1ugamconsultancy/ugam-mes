const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  if (name === 'bcrypt') return {};
  return originalLoad.call(this, name, ...args);
};
const { EnterpriseService } = require('../.security-build/enterprise/enterprise.service');
const { EnterpriseController } = require('../.security-build/enterprise/enterprise.controller');
const { AuthGuard } = require('../.security-build/auth/auth.guard');
const { Reflector } = require('@nestjs/core');
const { accessStorage } = require('../.security-build/auth/access-context');
const { PAGE_KEYS, validatePageVisibility } = require('../.security-build/enterprise/page-visibility');
const { Plant } = require('../.security-build/plants/plants.entity');
const { Organization } = require('../.security-build/enterprise/organization.entity');
const { DatabaseService } = require('../.security-build/database/database.service');

test('startup migration reports readiness only after successful database execution', async () => {
  const db = new DatabaseService();
  let release;
  db.pool = { query: () => new Promise(resolve => { release = resolve; }) };
  const running = db.runPageVisibilityMigration();
  assert.equal(db.isPageVisibilityReady(), false);
  release(); await running;
  assert.equal(db.isPageVisibilityReady(), true);
  db.pool = { query: async () => { throw new Error('database unavailable'); } };
  await assert.rejects(db.runPageVisibilityMigration(), /database unavailable/);
  assert.equal(db.isPageVisibilityReady(), false);
});

function fixture() {
  const records = new Map();
  const plants = [{ id: 'a', organizationId: 'org' }, { id: 'b', organizationId: 'org' }];
  const org = { id: 'org' };
  const plantRepo = { findOneBy: async ({ id }) => plants.find(p => p.id === id) };
  const orgRepo = { findOneBy: async () => org };
  const manager = {
    transaction: async fn => fn(manager),
    getRepository: type => type === Plant ? plantRepo : type === Organization ? orgRepo : {},
    query: async (sql, args) => {
      if (sql.startsWith('INSERT INTO plant_page_visibility')) records.set(`${args[0]}:${args[1]}`, args[2]);
      if (sql.startsWith('SELECT page_key')) return PAGE_KEYS.filter(key => records.has(`${args[0]}:${key}`)).map(key => ({ pageKey: key, visible: records.get(`${args[0]}:${key}`) }));
      return [];
    },
  };
  orgRepo.manager = manager; plantRepo.manager = manager;
  const service = new EnterpriseService(orgRepo, plantRepo, {}, {}, {});
  const as = (role, plantId, fn) => accessStorage.run({ sub: 'actor', role, plantId }, fn);
  return { service, as, records, plants, org };
}

test('defaults show every page and missing plants are rejected', async () => {
  const { service, as } = fixture();
  const result = await as('ADMIN', 'a', () => service.getPageVisibility());
  assert.equal(result.plantId, 'a'); assert.equal(Object.keys(result.pages).length, PAGE_KEYS.length);
  assert.ok(Object.values(result.pages).every(Boolean));
  await assert.rejects(as('SUPER_ADMIN', null, () => service.getPageVisibility('missing')), { status: 404 });
});
test('saved settings persist across reads and remain isolated between plants', async () => {
  const { service, as } = fixture();
  await as('SUPER_ADMIN', null, () => service.updatePageVisibility('a', { pageKey: '/dashboard', visible: false }));
  assert.equal((await as('ADMIN', 'a', () => service.getPageVisibility())).pages['/dashboard'], false);
  assert.equal((await as('ADMIN', 'b', () => service.getPageVisibility())).pages['/dashboard'], true);
  await as('SUPER_ADMIN', null, () => service.updatePageVisibility('a', { pageKey: '/dashboard', visible: true }));
  assert.equal((await as('ADMIN', 'a', () => service.getPageVisibility())).pages['/dashboard'], true);
});
test('ordinary users cannot write settings or read another plant', async () => {
  const { service, as, records } = fixture();
  for (const role of ['ADMIN', 'OPERATOR', 'SUPERVISOR']) {
    await assert.rejects(as(role, 'a', () => service.updatePageVisibility('a', { pageKey: '/quality', visible: false })), { status: 403 });
    await assert.rejects(as(role, 'a', () => service.getPageVisibility('b')), { status: 403 });
  }
  await assert.rejects(as('OPERATOR', null, () => service.getPageVisibility()), { status: 403 });
  assert.equal(records.size, 0);
});
test('archived plants and archived parent organizations cannot be changed', async () => {
  const { service, as, plants, org, records } = fixture();
  plants[0].archivedAt = new Date();
  await assert.rejects(as('SUPER_ADMIN', null, () => service.updatePageVisibility('a', { pageKey: '/quality', visible: false })), { status: 409 });
  org.archivedAt = new Date();
  await assert.rejects(as('SUPER_ADMIN', null, () => service.updatePageVisibility('b', { pageKey: '/quality', visible: false })), { status: 409 });
  assert.equal(records.size, 0);
});
test('invalid values and protected/unknown page keys are rejected', () => {
  for (const dto of [null, [], {}, { pageKey: '/login', visible: false }, { pageKey: '/super-admin', visible: false },
    { pageKey: '/dashboard', visible: 'false' }, { pageKey: '/dashboard', visible: true, plantId: 'b' }]) {
    assert.throws(() => validatePageVisibility(dto), { status: 400 });
  }
});
test('controller guard enforces superadmin endpoints and authentication', async () => {
  for (const method of ['getPageVisibility', 'updatePageVisibility']) {
    const guard = new AuthGuard({ authenticateToken: async () => ({ role: 'ADMIN', plantId: 'a' }) }, new Reflector());
    const context = { getClass: () => EnterpriseController, getHandler: () => EnterpriseController.prototype[method],
      switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: 'Bearer test' } }) }) };
    await assert.rejects(guard.canActivate(context), { status: 403 });
    const unauthenticated = { ...context, switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }) };
    await assert.rejects(guard.canActivate(unauthenticated), { status: 401 });
  }
});
