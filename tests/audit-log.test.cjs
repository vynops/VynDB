const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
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
    Date,
    Buffer,
    URL,
  }, { filename: file })
  return exports
}

class MockResponse {
  constructor(body, status = 200) {
    this.body = body
    this.status = status
    this.cookies = { set: (...args) => { this.cookie = args } }
  }
  static json(body, options) { return new MockResponse(body, options?.status) }
}

test('audit store persists entries and surfaces a corrupt log instead of returning empty', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-audit-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = loadTypeScript('src/lib/audit-store.ts', {}, directory)

  const entry = store.appendAudit({ actor: 'admin@vyndb.local', action: 'user.create', resource: 'user', success: true })
  assert.equal(store.loadAuditLog()[0].id, entry.id)
  fs.writeFileSync(path.join(directory, 'data', 'audit-log.json'), '{broken')
  assert.throws(() => store.loadAuditLog(), /Unable to read audit log/)
})

test('audit endpoint returns the requested entries only to admins', async () => {
  const entries = Array.from({ length: 120 }, (_, index) => ({ id: `audit-${index}` }))
  let allowed = true
  let reads = 0
  const forbidden = MockResponse.json({ error: 'Forbidden' }, { status: 403 })
  const route = loadTypeScript('src/app/api/audit/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => allowed ? { email: 'admin@vyndb.local' } : forbidden },
    '@/lib/audit-store': { loadAuditLog: () => { reads++; return entries } },
  }, process.cwd())

  const response = await route.GET({ url: 'http://localhost/api/audit?limit=100' })
  assert.equal(response.body.entries.length, 100)
  assert.equal(response.body.entries[0].id, 'audit-0')
  assert.equal((await route.GET({ url: 'http://localhost/api/audit?limit=NaN' })).body.entries.length, 100)
  allowed = false
  assert.equal(await route.GET({ url: 'http://localhost/api/audit' }), forbidden)
  assert.equal(reads, 2)
})

test('login success and failure are audited without recording credentials', async () => {
  const entries = []
  const user = { id: 'admin-1', email: 'admin@vyndb.local', name: 'Admin', role: 'admin', active: true, passwordHash: 'hash', passwordSalt: 'salt' }
  const route = loadTypeScript('src/app/api/auth/login/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/user-store': {
      findUserByEmail: email => email === user.email ? user : null,
      touchLastLogin: () => {},
      verifyPassword: password => password === 'correct-password',
    },
    '@/lib/auth': { createSession: async () => 'session-token', sessionCookieName: () => 'session' },
    '@/lib/audit-store': { appendAudit: entry => entries.push(entry) },
  }, process.cwd())

  const denied = await route.POST({ json: async () => ({ email: user.email, password: 'wrong-password' }) })
  assert.equal(denied.status, 401)
  const accepted = await route.POST({ json: async () => ({ email: user.email, password: 'correct-password' }) })
  assert.equal(accepted.status, 200)
  assert.deepEqual(JSON.parse(JSON.stringify(entries.map(({ actor, action, resource, success, details }) => ({ actor, action, resource, success, details: details ?? null })))), [
    { actor: user.email, action: 'auth.login', resource: 'session', success: false, details: { reason: 'invalid_credentials' } },
    { actor: user.email, action: 'auth.login', resource: 'session', success: true, details: null },
  ])
  assert.equal(JSON.stringify(entries).includes('wrong-password'), false)
  assert.equal(JSON.stringify(entries).includes('correct-password'), false)
})

test('authenticated logout is audited against the user session', async () => {
  const entries = []
  const route = loadTypeScript('src/app/api/auth/logout/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': {
      getSessionFromRequest: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }),
      sessionCookieName: () => 'session',
    },
    '@/lib/audit-store': { appendAudit: entry => entries.push(entry) },
  }, process.cwd())

  const response = await route.POST({})
  assert.equal(response.status, 200)
  assert.equal(entries[0].action, 'auth.logout')
  assert.equal(entries[0].actor, 'admin@vyndb.local')
  assert.equal(entries[0].success, true)
})

test('admin user management actions are audited with field names, never submitted values', async () => {
  const entries = []
  const created = { id: 'user-2', email: 'person@vyndb.local', name: 'Person', role: 'viewer', active: true }
  let current = { ...created }
  const route = loadTypeScript('src/app/api/team/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': { createUser: () => created, listUsers: () => [] },
    '@/lib/audit-store': { appendAudit: entry => entries.push(entry) },
  }, process.cwd())
  const create = await route.POST({ json: async () => ({ email: created.email, name: created.name, role: created.role, password: 'secret-password' }) })
  assert.equal(create.status, 201)

  const editRoute = loadTypeScript('src/app/api/team/[id]/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': { requireRole: async () => ({ id: 'admin-1', email: 'admin@vyndb.local' }) },
    '@/lib/user-store': {
      findUserById: () => current,
      updateUser: (id, body) => { current = { ...current, ...body }; return current },
      deleteUser: () => {},
    },
    '@/lib/audit-store': { appendAudit: entry => entries.push(entry) },
  }, process.cwd())
  await editRoute.PUT({ json: async () => ({ role: 'editor', password: 'another-secret' }) }, { params: Promise.resolve({ id: created.id }) })
  await editRoute.DELETE({}, { params: Promise.resolve({ id: created.id }) })

  assert.deepEqual(JSON.parse(JSON.stringify(entries.map(({ action, actor, resourceId, details }) => ({ action, actor, resourceId, details: details ?? null })))), [
    { action: 'user.create', actor: 'admin@vyndb.local', resourceId: created.id, details: { email: created.email, role: created.role } },
    { action: 'user.update', actor: 'admin@vyndb.local', resourceId: created.id, details: { fields: ['role', 'password'] } },
    { action: 'user.delete', actor: 'admin@vyndb.local', resourceId: created.id, details: { email: created.email } },
  ])
  assert.equal(JSON.stringify(entries).includes('secret'), false)
})

test('super-admin designation script writes a durable audit event', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-super-admin-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const data = path.join(directory, 'data')
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, 'users.json'), JSON.stringify([
    { id: 'admin-1', email: 'owner@vyndb.local', role: 'admin', active: true, superAdmin: false },
  ]))

  const script = path.join(__dirname, '..', 'scripts', 'designate-super-admin.mjs')
  const result = spawnSync(process.execPath, [script, 'owner@vyndb.local'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, VYNDB_AUDIT_ACTOR: 'operator' },
  })
  assert.equal(result.status, 0, result.stderr)
  const entries = JSON.parse(fs.readFileSync(path.join(data, 'audit-log.json'), 'utf8'))
  assert.equal(entries[0].actor, 'operator')
  assert.equal(entries[0].action, 'user.super_admin.designate')
  assert.equal(entries[0].resourceId, 'admin-1')
  assert.deepEqual(entries[0].details, { email: 'owner@vyndb.local' })
})
