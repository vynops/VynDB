const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function loadTypeScript(file, mocks, cwd) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const exports = {}
  vm.runInNewContext(compiled, {
    exports,
    require: name => name in mocks ? mocks[name] : require(name),
    process: { cwd: () => cwd, env: process.env },
    Buffer,
    Date,
  }, { filename: file })
  return exports
}

class MockResponse {
  constructor(body, status = 200) { this.body = body; this.status = status }
  static json(body, options) { return new MockResponse(body, options?.status) }
}

test('user store persists edit, deactivate, reactivate, and delete', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-team-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = loadTypeScript('src/lib/user-store.ts', {}, directory)
  const user = store.createUser({ email: 'demo@vyndb.local', name: 'Demo User', role: 'viewer', password: 'temporary-password' })

  const edited = store.updateUser(user.id, { name: 'Demo User Edited', role: 'editor' })
  assert.equal(edited.name, 'Demo User Edited')
  assert.equal(edited.role, 'editor')
  store.updateUser(user.id, { password: 'updated-temporary-password' })
  const updated = store.findUserById(user.id)
  assert.equal(store.verifyPassword('temporary-password', updated.passwordHash, updated.passwordSalt), false)
  assert.equal(store.verifyPassword('updated-temporary-password', updated.passwordHash, updated.passwordSalt), true)

  assert.equal(store.updateUser(user.id, { active: false }).active, false)
  assert.equal(store.findUserById(user.id).active, false)
  assert.equal(store.updateUser(user.id, { active: true }).active, true)
  assert.equal(store.findUserById(user.id).active, true)

  store.deleteUser(user.id)
  assert.equal(store.findUserById(user.id), null)
})

test('the seeded admin is the super-admin and cannot be demoted or deleted', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-team-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = loadTypeScript('src/lib/user-store.ts', {}, directory)
  const admin = store.findUserByEmail('admin@vyndb.local')
  assert.equal(store.isSuperAdmin(admin), true)
  assert.equal(store.isSuperAdmin(store.findUserByEmail('viewer@vyndb.local')), false)
  assert.throws(() => store.updateUser(admin.id, { role: 'viewer' }), /must remain an admin/)
  assert.throws(() => store.deleteUser(admin.id), /cannot be deleted/)
  assert.equal(store.isSuperAdmin(store.updateUser(admin.id, { active: false })), false)
})

test('team list route returns the active state for every user', async () => {
  const route = loadTypeScript('src/app/api/team/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': {
      listUsers: () => [
        { id: 'admin-1', email: 'admin@vyndb.local', name: 'Admin', role: 'admin', active: true, superAdmin: true },
        { id: 'demo-1', email: 'demo@vyndb.local', name: 'Demo User', role: 'viewer', active: false },
      ],
      createUser: () => {},
    },
    '@/lib/audit-store': { appendAudit: () => {} },
  }, process.cwd())

  const result = await route.GET({})
  assert.equal(result.status, 200)
  assert.equal(result.body[0].active, true)
  assert.equal(result.body[0].superAdmin, true)
  assert.equal(result.body[1].superAdmin, false)
  assert.equal(result.body[1].active, false)
})

test('team edit route requires admin and forwards editable fields', async () => {
  const calls = []
  const route = loadTypeScript('src/app/api/team/[id]/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': {
      updateUser: (id, body) => { calls.push({ id, body }); return { id, email: 'demo@vyndb.local', name: body.name ?? 'Demo User', role: body.role ?? 'viewer', active: body.active ?? true } },
      deleteUser: () => {},
      findUserById: () => ({ id: 'demo-1', role: 'viewer' }),
    },
    '@/lib/audit-store': { appendAudit: () => {} },
  }, process.cwd())

  const result = await route.PUT({ json: async () => ({ name: 'Renamed Demo', role: 'editor' }) }, { params: Promise.resolve({ id: 'demo-1' }) })
  assert.equal(result.status, 200)
  assert.deepEqual(calls, [{ id: 'demo-1', body: { name: 'Renamed Demo', role: 'editor' } }])
})

test('team status route accepts deactivate and reactivate for non-admin users', async () => {
  const calls = []
  const route = loadTypeScript('src/app/api/team/[id]/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': {
      updateUser: (id, body) => { calls.push({ id, active: body.active }); return { id, email: 'demo@vyndb.local', name: 'Demo User', role: 'viewer', active: body.active } },
      deleteUser: () => {},
      findUserById: () => ({ id: 'demo-1', role: 'viewer' }),
    },
    '@/lib/audit-store': { appendAudit: () => {} },
  }, process.cwd())

  for (const active of [false, true]) {
    const result = await route.PUT({ json: async () => ({ active }) }, { params: Promise.resolve({ id: 'demo-1' }) })
    assert.equal(result.status, 200)
    assert.equal(result.body.active, active)
  }
  assert.deepEqual(calls, [{ id: 'demo-1', active: false }, { id: 'demo-1', active: true }])
})

test('team delete route requires admin and removes the selected user', async () => {
  let deletedId
  const route = loadTypeScript('src/app/api/team/[id]/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': {
      updateUser: () => null,
      deleteUser: id => { deletedId = id },
      findUserById: () => null,
    },
    '@/lib/audit-store': { appendAudit: () => {} },
  }, process.cwd())

  const result = await route.DELETE({}, { params: Promise.resolve({ id: 'demo-1' }) })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(deletedId, 'demo-1')
})
