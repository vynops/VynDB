const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const LIB = path.join(__dirname, '..', 'src', 'lib')
const source = require('../src/lib/update-source.js')
const { createRuntime, isSameOrDescendant } = require('../src/lib/update-pm2.js')
const job = require('../src/lib/update-job.js')

const BASE = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const BODY = 'Fixes\nVYNDB_DATA_COMPATIBLE: true'
const realFetch = globalThis.fetch
const scratchDirs = []
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.VYNDB_UPDATES_ENABLED
  while (scratchDirs.length) fs.rmSync(scratchDirs.pop(), { recursive: true, force: true })
})
const scratch = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-release-test-')); scratchDirs.push(dir); return dir }

function loadTs(file, mocks = {}, env = process.env, cwd = process.cwd()) {
  const full = path.join(__dirname, '..', file)
  const compiled = ts.transpileModule(fs.readFileSync(full, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const exports = {}
  const resolve = name => {
    if (name in mocks) return mocks[name]
    if (name.startsWith('@/lib/')) return require(path.join(LIB, name.slice(6)))
    if (name.startsWith('./')) return require(path.join(path.dirname(full), name))
    return require(name)
  }
  vm.runInNewContext(compiled, { exports, require: resolve, process: { ...process, env, cwd: () => cwd, platform: process.platform }, Buffer, Date, console }, { filename: full })
  return exports
}

const response = (status, body, headers = {}) => new Response(status === 302 ? null : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers })
const entry = content => ({ sha256: createHash('sha256').update(content).digest('hex'), size: Buffer.byteLength(content), executable: false })
const manifestJson = JSON.stringify({ commit: TARGET, date: '2026-11-20T00:00:00Z', tag: 'v2.0.0', dataCompatible: true, files: { 'src/app/page.tsx': entry('new') } })
const release = (overrides = {}) => ({
  tag_name: 'v2.0.0', name: 'v2.0.0', draft: false, prerelease: false, body: BODY, html_url: 'https://github.com/vynops/VynDB/releases/tag/v2.0.0',
  published_at: '2026-11-20T00:00:00Z', assets: [{ name: 'vyndb-manifest.json' }, { name: 'vyndb-sha256.txt' }, { name: 'vyndb-source.tar.gz' }], ...overrides,
})
function github(routes) {
  const seen = []
  globalThis.fetch = async url => {
    const href = String(url)
    seen.push(href)
    for (const [pattern, reply] of routes) if (href.includes(pattern)) return typeof reply === 'function' ? reply(href) : reply.clone()
    return response(404, { message: 'Not Found' })
  }
  return seen
}
const standardRoutes = (overrides = {}) => [
  ['/releases/latest', response(200, release(overrides.release))],
  ['/compare/', response(200, overrides.compare ?? { status: 'ahead', head_commit: { sha: TARGET }, files: [{ filename: 'src/app/page.tsx', status: 'modified' }] })],
  ['vyndb-sha256.txt', response(200, `${overrides.checksum ?? createHash('sha256').update(manifestJson).digest('hex')}  vyndb-manifest.json\n`)],
  ['vyndb-manifest.json', response(200, manifestJson)],
  ['raw.githubusercontent.com', href => response(200, href.includes(`/${TARGET}/src/app/page.tsx`) ? 'new' : 'wrong')],
]

test('real release packages exclude tracked client data and secrets', () => {
  const directory = scratch()
  const repo = path.join(directory, 'repo')
  const install = path.join(directory, 'install')
  fs.mkdirSync(repo)
  fs.mkdirSync(install)
  const publicFiles = {
    'src/app/page.tsx': 'application',
    'scripts/start-app.sh': 'launcher',
    'scripts/ensure-env.mjs': 'bootstrap',
    'ecosystem.config.js': 'process config',
  }
  const privateFiles = {
    'data/execution-claims/claim.json': 'publisher data',
    '.env.local': 'publisher environment',
    'certs/service.pem': 'publisher certificate',
    'backups/snapshot.json': 'publisher backup',
    'logs/server.log': 'publisher log',
    'reports/events.jsonl': 'publisher events',
    'nested/.env.production': 'publisher nested environment',
    'nested/node_modules/example/index.js': 'publisher dependencies',
    '.next/cache/build': 'publisher build',
  }
  for (const [name, content] of Object.entries({ ...publicFiles, ...privateFiles })) {
    const file = path.join(repo, ...name.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  git('add', '--force', '--all')
  git('-c', 'user.name=VynDB Test', '-c', 'user.email=test@vyndb.local', 'commit', '-q', '-m', 'package fixture')
  const archive = path.join(directory, 'release.tar.gz')
  const manifestFile = path.join(directory, 'manifest.json')
  const output = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'package-release.mjs'), repo, archive, manifestFile, 'v1.0.0'], {
    encoding: 'utf8', env: { ...process.env, VYNDB_RELEASE_BODY: BODY },
  })
  assert.match(output, /Excluded .* protected/)
  const packaged = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  assert.deepEqual(Object.keys(packaged.files).sort(), Object.keys(publicFiles).sort())
  assert.equal(packaged.dataCompatible, true)

  const clientFiles = {
    'data/execution-claims/claim.json': 'client data',
    '.env.local': 'client environment',
    'certs/service.pem': 'client certificate',
  }
  for (const [name, content] of Object.entries(clientFiles)) {
    const file = path.join(install, ...name.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  execFileSync('tar', ['-xzf', archive, '-C', install])
  for (const [name, content] of Object.entries(clientFiles)) {
    assert.equal(fs.readFileSync(path.join(install, ...name.split('/')), 'utf8'), content)
  }
  for (const name of Object.keys(privateFiles).filter(name => !(name in clientFiles))) {
    assert.equal(fs.existsSync(path.join(install, ...name.split('/'))), false, name)
  }
  assert.equal(fs.readFileSync(path.join(install, 'src', 'app', 'page.tsx'), 'utf8'), publicFiles['src/app/page.tsx'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(install, 'release-version.json'), 'utf8')).tag, 'v1.0.0')
})

test('release source verifies latest tag, comparison, checksum and pins downloads to the release commit', async () => {
  const seen = github(standardRoutes())
  const loaded = await source.loadLatestRelease(BASE, 'v2.0.0', TARGET)
  assert.equal(loaded.manifest.commit, TARGET)
  assert.equal((await loaded.download('src/app/page.tsx', { size: 3 })).toString(), 'new')
  assert.ok(seen.some(url => url === `https://raw.githubusercontent.com/vynops/VynDB/${TARGET}/src/app/page.tsx`))
})

test('release source refuses stale approvals, tampered manifests, maintenance releases and untrusted redirects', async () => {
  github(standardRoutes())
  await assert.rejects(source.loadLatestRelease(BASE, 'v1.9.0', TARGET), /no longer the latest/)
  github(standardRoutes({ checksum: '0'.repeat(64) }))
  await assert.rejects(source.loadLatestRelease(BASE, 'v2.0.0', TARGET), /checksum does not match/)
  github(standardRoutes({ release: { body: 'no marker' } }))
  await assert.rejects(source.loadLatestRelease(BASE, 'v2.0.0', TARGET), /requires maintenance/)
  github(standardRoutes({ compare: { status: 'ahead', head_commit: { sha: TARGET }, files: [{ filename: 'package.json', status: 'modified' }] } }))
  await assert.rejects(source.loadLatestRelease(BASE, 'v2.0.0', TARGET), /Dependency/)
  github([...standardRoutes().slice(0, 2), ['vyndb-sha256.txt', response(302, null, { location: 'https://evil.example.com/x' })]])
  await assert.rejects(source.loadLatestRelease(BASE, 'v2.0.0', TARGET), /untrusted host/)
})

test('release check reports available, current, unknown, unavailable and failed explicitly', async () => {
  const { checkRelease } = loadTs('src/lib/release-check.ts')
  github(standardRoutes({ compare: { status: 'ahead', head_commit: { sha: TARGET }, files: [
    { filename: 'src/app/page.tsx', status: 'modified' }, { filename: 'src/lib/new.ts', status: 'added' }, { filename: 'src/lib/old.ts', status: 'removed' },
    { filename: 'migrations/002.sql', status: 'added' },
  ] } }))
  const available = await checkRelease(BASE)
  assert.equal(available.status, 'available')
  assert.equal(available.targetCommit, TARGET)
  assert.deepEqual(available.files.map(file => file.status), ['modified', 'added', 'removed', 'added'])
  assert.match(available.maintenance.join(' '), /Migration/)

  github(standardRoutes({ compare: { status: 'identical', head_commit: { sha: BASE }, files: [] } }))
  assert.equal((await checkRelease(BASE)).status, 'current')
  assert.equal((await checkRelease(null)).status, 'unknown')
  github([['/releases/latest', response(200, release())]])
  assert.match((await checkRelease(BASE)).message, /not found in the published repository/)
  github(standardRoutes({ compare: { status: 'diverged', files: [] } }))
  assert.equal((await checkRelease(BASE)).status, 'unknown')
  github([])
  assert.equal((await checkRelease(BASE)).status, 'unavailable')
  github([['/releases/latest', response(403, {})]])
  const failed = await checkRelease(BASE)
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /rate limiting/)
  globalThis.fetch = async () => { throw new TypeError('fetch failed') }
  assert.equal((await checkRelease(BASE)).status, 'failed')
  github(standardRoutes({ release: { assets: [] } }))
  assert.match((await checkRelease(BASE)).maintenance.join(' '), /no verified file manifest/)
})

function pm2Fixture(overrides = {}) {
  const root = fs.realpathSync(scratch())
  fs.mkdirSync(path.join(root, '.next'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { start: 'next start -p 3060' } }))
  const npmCli = path.join(root, 'npm-cli.js')
  fs.writeFileSync(npmCli, '#!/usr/bin/env node\n')
  const state = { status: 'online', pid: 100 }
  const item = () => ({ pm_id: 3, name: 'vyndb', pid: state.pid, pm2_env: { status: state.status, exec_mode: 'fork_mode', pm_cwd: root, pm_exec_path: npmCli, args: ['start'], ...overrides } })
  const calls = []
  const parents = { 300: 200, 200: 100, 100: 1, 999: 1 }
  const probeResult = { pid: 300, commit: TARGET, startedAt: Date.now() + 5000 }
  const runtime = createRuntime({
    root, appId: 3, serverPid: 300, port: 3060, pm2Cli: 'pm2', npmCli, healthToken: 'f'.repeat(64),
    getParent: pid => parents[pid] ?? null, pause: async () => {}, probe: async () => probeResult,
    invoke: (_cli, args) => {
      calls.push(args.join(' '))
      if (args[0] === 'stop') state.status = 'stopped'
      if (args[0] === 'restart') state.status = 'online'
      return args[0] === 'jlist' ? JSON.stringify([item()]) : ''
    },
  })
  return { runtime, calls, state, probeResult }
}

test('PM2 runtime accepts the npm launcher when the server descends from the PM2 process', async () => {
  assert.equal(isSameOrDescendant(300, 100, pid => ({ 300: 200, 200: 100 })[pid]), true)
  assert.equal(isSameOrDescendant(300, 101, pid => ({ 300: 200, 200: 100 })[pid]), false)
  const { runtime, calls, probeResult } = pm2Fixture()
  await runtime.check()
  await runtime.stop()
  await runtime.start()
  assert.equal(await runtime.healthy(TARGET), true)
  assert.ok(calls.includes('stop 3') && calls.includes('restart 3'))
  probeResult.commit = BASE
  assert.equal(await runtime.healthy(TARGET), false)
})

test('PM2 runtime rejects a process that does not belong to this installation', async () => {
  await assert.rejects(pm2Fixture({ pm_cwd: os.tmpdir() }).runtime.check(), /identity does not match/)
  await assert.rejects(pm2Fixture({ args: ['run', 'dev'] }).runtime.check(), /identity does not match/)
  await assert.rejects(pm2Fixture({ exec_mode: 'cluster_mode' }).runtime.check(), /identity does not match/)
  const moved = pm2Fixture()
  moved.state.pid = 999
  await assert.rejects(moved.runtime.check(), /changed since update approval/)
})

test('update job lock is exclusive, durable and survives a missing status as manual recovery', () => {
  const root = scratch()
  fs.mkdirSync(path.join(root, 'data'))
  const launches = []
  const status = job.startJob(root, { tag: 'v2.0.0', commit: TARGET, baseCommit: BASE, appId: 3, serverPid: 300, port: 3060, approvedBy: 'admin@vyndb.local' }, (_cli, args) => launches.push(args))
  assert.equal(status.phase, 'queued')
  assert.deepEqual(launches[0].slice(0, 2), ['start', path.join(root, 'scripts', 'update-worker.js')])
  assert.ok(launches[0].includes('--no-autorestart'))
  assert.equal(launches[0].at(-1), status.id)
  const state = job.stateDirectory(root, false)
  assert.match(job.readActiveJob(state).healthToken, /^[a-f0-9]{64}$/)
  assert.deepEqual({ ...job.readStatus(root), updatedAt: undefined }, { ...status, locked: true, updatedAt: undefined })
  assert.throws(() => job.startJob(root, { tag: 'v2.0.0' }, () => {}), /already active/)
  fs.rmSync(path.join(state, 'status.json'))
  assert.equal(job.readStatus(root).phase, 'manual-recovery-required')
  job.releaseLock(state)
  assert.equal(job.readStatus(root), null)
})

const productionEnv = root => ({ NODE_ENV: 'production', VYNDB_UPDATES_ENABLED: 'true', VYNDB_BUILD_SOURCE: 'manifest', VYNDB_BUILD_COMMIT: BASE, pm_id: '3', VYNDB_UPDATES_WINDOWS_ACL_CONFIRMED: 'true', ROOT: root })

class MockResponse {
  constructor(body, init) { this.body = body; this.status = typeof init === 'number' ? init : init?.status ?? 200 }
  static json(body, options) { return new MockResponse(body, options?.status) }
}

function installRoute(env, root, { superAdmin = true, audits = [] } = {}) {
  const session = { id: 'admin-1', email: 'admin@vyndb.local' }
  const release = loadTs('src/lib/release-install.ts', {}, env, root)
  return {
    release,
    route: loadTs('src/app/api/settings/release/install/route.ts', {
      'next/server': { NextResponse: MockResponse },
      '@/lib/auth': {
        requireRole: async () => session,
        requireSuperAdmin: async () => superAdmin ? session : MockResponse.json({ error: 'Forbidden' }, { status: 403 }),
        isSameOriginRequest: req => req.origin !== 'https://evil.example.com',
      },
      '@/lib/audit-store': { appendAudit: entry => audits.push(entry) },
      '@/lib/release-install': release,
      '@/lib/update-job.js': { readStatus: () => null, startJob: (_root, details) => ({ id: 'job-1', phase: 'queued', ...details }) },
    }, env, root),
  }
}
const request = (body, origin) => ({ origin, json: async () => body })

test('installation is disabled by default and requires super-admin, same origin, recent verification and typed confirmation', async () => {
  const root = scratch()
  fs.mkdirSync(path.join(root, 'data'))
  fs.writeFileSync(path.join(root, 'release-version.json'), JSON.stringify({ commit: BASE }))
  const identity = { tag: 'v2.0.0', commit: TARGET }

  const disabled = installRoute({ NODE_ENV: 'production' }, root)
  const reasons = (await disabled.route.GET({})).body.disabledReasons
  assert.match(reasons.join(' '), /VYNDB_UPDATES_ENABLED/)
  assert.match(reasons.join(' '), /release-manifest baseline/)
  assert.equal((await disabled.route.POST(request({ ...identity, confirmation: 'v2.0.0' }))).status, 503)

  const env = productionEnv(root)
  assert.equal((await installRoute(env, root, { superAdmin: false }).route.POST(request({ ...identity, confirmation: 'v2.0.0' }))).status, 403)
  const audits = []
  const { route, release } = installRoute(env, root, { audits })
  assert.equal((await route.POST(request({ ...identity, confirmation: 'v2.0.0' }, 'https://evil.example.com'))).status, 403)
  assert.equal((await route.POST(request({ ...identity, confirmation: 'v2.0' }))).status, 400)
  assert.equal((await route.POST(request({ ...identity, confirmation: 'v2.0.0' }))).status, 409)
  release.recordVerification(root, { ...identity, baseCommit: BASE, by: 'admin-1' })
  const accepted = await route.POST(request({ ...identity, confirmation: 'v2.0.0' }))
  assert.equal(accepted.status, 202)
  assert.equal(accepted.body.status.approvedBy, 'admin@vyndb.local')
  assert.equal(accepted.body.status.baseCommit, BASE)
  assert.equal(audits.at(-1).action, 'update.approve')
  assert.equal(audits.at(-1).success, true)
  assert.equal((await route.POST(request({ ...identity, confirmation: 'v2.0.0' }))).status, 409, 'a verification approves only one installation')
})

test('health endpoint answers only the active job token', async () => {
  const root = scratch()
  fs.mkdirSync(path.join(root, 'data'))
  job.startJob(root, { tag: 'v2.0.0', commit: TARGET }, () => {})
  const token = job.readActiveJob(job.stateDirectory(root, false)).healthToken
  const route = loadTs('src/app/api/settings/release/health/route.ts', { 'next/server': { NextResponse: MockResponse } }, { VYNDB_BUILD_COMMIT: TARGET }, root)
  const call = value => route.GET({ headers: { get: () => value } })
  assert.equal(call(null).status, 404)
  assert.equal(call('0'.repeat(64)).status, 404)
  const ok = call(token)
  assert.equal(ok.status, 200)
  assert.equal(ok.body.commit, TARGET)
})
