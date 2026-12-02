const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function loadTypeScript(file, mocks, cwd, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const exports = {}
  vm.runInNewContext(compiled, {
    exports,
    require: name => name in mocks ? mocks[name] : require(name),
    process: { cwd: () => cwd, env: process.env },
    Date,
    Buffer,
    ...globals,
  }, { filename: file })
  return exports
}

class MockResponse {
  constructor(body, status = 200) {
    this.body = body
    this.status = status
    this.cookies = { set: (...args) => { this.cookie = args } }
    this.headers = { set: () => {} }
  }
  static json(body, options) { return new MockResponse(body, options?.status) }
  static next() { return new MockResponse(null) }
  static redirect(url) { return new MockResponse(url.pathname, 307) }
}

test('fresh bootstrap users receive the documented defaults and must change them', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-first-login-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = loadTypeScript('src/lib/user-store.ts', {}, directory)

  const admin = store.findUserByEmail('admin@vyndb.local')
  const viewer = store.findUserByEmail('viewer@vyndb.local')
  assert.ok(admin)
  assert.equal(admin.role, 'admin')
  assert.equal(admin.mustChangePassword, true)
  assert.equal(store.verifyPassword('changeme', admin.passwordHash, admin.passwordSalt), true)
  assert.equal(viewer.mustChangePassword, true)
})

test('password change validates the current password and refreshes the session', async () => {
  const auditEntries = []
  let user = {
    id: 'admin-1', email: 'admin@vyndb.local', name: 'Admin', role: 'admin', active: true,
    passwordHash: 'hash', passwordSalt: 'salt', mustChangePassword: true,
  }
  let sessionPayload
  const route = loadTypeScript('src/app/api/auth/change-password/route.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth': {
      createSession: async payload => { sessionPayload = payload; return 'new-session-token' },
      getSessionFromRequest: async () => ({ id: user.id, mustChangePassword: true }),
      sessionCookieName: () => 'vyndb_session',
    },
    '@/lib/user-store': {
      findUserById: () => user,
      updateUser: (id, updates) => { user = { ...user, ...updates }; return user },
      verifyPassword: password => password === 'changeme',
    },
    '@/lib/audit-store': { appendAudit: entry => auditEntries.push(entry) },
  }, process.cwd())

  const short = await route.POST({ json: async () => ({ currentPassword: 'changeme', newPassword: 'short' }) })
  assert.equal(short.status, 400)
  assert.equal(user.mustChangePassword, true)

  const wrong = await route.POST({ json: async () => ({ currentPassword: 'wrong-password', newPassword: 'A-long-new-passphrase-2026' }) })
  assert.equal(wrong.status, 400)
  assert.equal(user.mustChangePassword, true)

  const changed = await route.POST({ json: async () => ({ currentPassword: 'changeme', newPassword: 'A-long-new-passphrase-2026' }) })
  assert.equal(changed.status, 200)
  assert.equal(user.password, 'A-long-new-passphrase-2026')
  assert.equal(user.mustChangePassword, false)
  assert.equal(sessionPayload.mustChangePassword, false)
  assert.equal(changed.cookie[0], 'vyndb_session')
  assert.equal(changed.cookie[1], 'new-session-token')
  assert.equal(changed.cookie[2].httpOnly, true)
  assert.equal(changed.cookie[2].secure, false)
  assert.equal(changed.cookie[2].sameSite, 'lax')
  assert.equal(changed.cookie[2].maxAge, 7 * 86400)
  assert.equal(changed.cookie[2].path, '/')
  assert.deepEqual(JSON.parse(JSON.stringify(auditEntries.map(({ action, success, details }) => ({ action, success, details: details ?? null })))), [
    { action: 'auth.password_change', success: false, details: { reason: 'current_password_invalid' } },
    { action: 'auth.password_change', success: true, details: null },
  ])
  assert.equal(JSON.stringify(auditEntries).includes('changeme'), false)
})

test('role-protected APIs deny sessions that still require an initial password change', async () => {
  const auth = loadTypeScript('src/lib/auth.ts', {
    jose: { jwtVerify: async () => ({ payload: { id: 'admin-1', email: 'admin@vyndb.local', name: 'Admin', role: 'admin', mustChangePassword: true } }) },
    'next/headers': {},
    'next/server': { NextResponse: MockResponse },
    './user-store': { findUserById: () => ({ active: true, mustChangePassword: true }) },
  }, process.cwd(), { TextEncoder, process: { cwd: process.cwd, env: { VYNDB_SECRET: 'test-secret-with-at-least-thirty-two-bytes' } } })
  const response = await auth.requireRole({ cookies: { get: () => ({ value: 'valid-session' }) } }, 'viewer')
  assert.equal(response.status, 403)
  assert.equal(response.body.error, 'Password change required')
})

test('middleware redirects forced users and only allows password change or logout APIs', async () => {
  const middleware = loadTypeScript('src/middleware.ts', {
    'next/server': { NextResponse: MockResponse },
    '@/lib/auth-edge': { getSessionState: async () => ({ mustChangePassword: true }) },
  }, process.cwd())
  const request = pathname => ({
    nextUrl: { pathname, clone() { return { pathname: this.pathname } } },
    headers: { get: () => 'test-request-id' },
  })

  const dashboard = await middleware.middleware(request('/overview'))
  assert.equal(dashboard.status, 307)
  assert.equal(dashboard.body, '/change-password')

  const blockedApi = await middleware.middleware(request('/api/settings'))
  assert.equal(blockedApi.status, 403)
  assert.equal(blockedApi.body.error, 'Password change required')

  assert.equal((await middleware.middleware(request('/change-password'))).status, 200)
  assert.equal((await middleware.middleware(request('/api/auth/change-password'))).status, 200)
  assert.equal((await middleware.middleware(request('/api/auth/logout'))).status, 200)
})
