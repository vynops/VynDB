// Isolated end-to-end test of release packaging and client-approved installation.
//   node tests/update-integration.cjs
// Creates a throw-away Git repository from this checkout, packages real releases with
// scripts/package-release.mjs, installs the first package WITHOUT Git into a scratch
// directory, runs it under a private PM2 daemon (PM2_HOME in the scratch directory),
// and drives the HTTP API: check, conflict, maintenance blocks, approval, install,
// build failure and rollback. GitHub is replaced by tests/update-mock-github.cjs.
// Nothing outside the scratch directory is modified. Takes several minutes.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash, pbkdf2Sync, randomBytes, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { findNodeCli } = require('../src/lib/update-pm2.js')

const SOURCE = path.resolve(__dirname, '..')
const KEEP = process.env.VYNDB_IT_KEEP === '1'
const LAUNCHER = process.env.VYNDB_IT_LAUNCHER || 'next'
const MARKER = 'VYNDB_DATA_COMPATIBLE: true'
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-it-')))
const repo = path.join(scratch, 'repo')
const install = path.join(scratch, 'install')
const assets = path.join(scratch, 'assets')
const tools = path.join(scratch, 'tools')
const stateFile = path.join(scratch, 'github-state.json')
const npmCli = findNodeCli('npm')
const log = message => console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`)

let port
let env
const github = { repo, assets, latest: null, releases: {} }
const saveGitHub = () => fs.writeFileSync(stateFile, JSON.stringify(github))

function run(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options })
}
const git = (...args) => run('git', args, { cwd: repo }).trim()
const npm = (args, cwd, extra = {}) => run(process.execPath, [npmCli, ...args], { cwd, env: { ...process.env, ...extra }, timeout: 20 * 60_000 })
let pm2Cli
const pm2 = args => run(process.execPath, [pm2Cli, ...args], { env, timeout: 60_000 })
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => { const { port: value } = server.address(); server.close(() => resolve(value)) })
    server.on('error', reject)
  })
}

function commit(message, changes) {
  for (const [name, content] of Object.entries(changes)) {
    const file = path.join(repo, ...name.split('/'))
    if (content === null) fs.rmSync(file)
    else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content) }
  }
  git('add', '-A')
  git('-c', 'user.name=VynDB IT', '-c', 'user.email=it@vyndb.local', 'commit', '-q', '-m', message)
  return git('rev-parse', 'HEAD')
}

function publish(tag, body, { latest = true } = {}) {
  const directory = path.join(assets, tag)
  fs.mkdirSync(directory, { recursive: true })
  const tarball = path.join(directory, 'vyndb-source.tar.gz')
  const manifest = path.join(directory, 'vyndb-manifest.json')
  run(process.execPath, [path.join(SOURCE, 'scripts', 'package-release.mjs'), repo, tarball, manifest, tag], { env: { ...process.env, VYNDB_RELEASE_BODY: body } })
  fs.writeFileSync(path.join(directory, 'vyndb-sha256.txt'), `${sha(manifest)}  vyndb-manifest.json\n${sha(tarball)}  vyndb-source.tar.gz\n`)
  github.releases[tag] = { commit: git('rev-parse', 'HEAD'), body, publishedAt: new Date().toISOString(), assets: ['vyndb-manifest.json', 'vyndb-sha256.txt', 'vyndb-source.tar.gz'] }
  if (latest) github.latest = tag
  saveGitHub()
  return JSON.parse(fs.readFileSync(manifest, 'utf8'))
}

const probeRoute = version => `import { NextResponse } from 'next/server'\n\nexport function GET() {\n  return NextResponse.json({ version: '${version}' })\n}\n`

function prepareRepository() {
  log(`scratch ${scratch}`)
  const skip = new Set(['node_modules', '.next', 'data', 'backups', 'logs', '.git'])
  fs.cpSync(SOURCE, repo, {
    recursive: true,
    filter: file => {
      const relative = path.relative(SOURCE, file)
      return !relative || !skip.has(relative.split(path.sep)[0])
    },
  })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  return commit('base', { 'src/app/api/it-probe/route.ts': probeRoute('one'), 'src/lib/it-obsolete.ts': 'export const obsolete = true\n' })
}

function writeUsers() {
  const user = (email, role, password, superAdmin) => {
    const salt = randomBytes(16).toString('hex')
    return {
      id: randomUUID(), email, name: email.split('@')[0], role, active: true, mustChangePassword: false,
      passwordHash: pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex'), passwordSalt: salt,
      createdAt: new Date().toISOString(), ...(superAdmin ? { superAdmin: true } : {}),
    }
  }
  fs.mkdirSync(path.join(install, 'data'), { recursive: true, mode: 0o750 })
  fs.writeFileSync(path.join(install, 'data', 'users.json'), JSON.stringify([
    user('owner@it.local', 'admin', 'owner-password', true),
    user('helper@it.local', 'admin', 'helper-password', false),
  ], null, 2))
  fs.writeFileSync(path.join(install, 'data', 'client-sentinel.json'), JSON.stringify({ client: 'data', at: Date.now() }))
}

// node:http without connection pooling avoids keep-alive reuse races across long pauses and restarts.
function http(method, route, { cookie, body, origin = true } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (cookie) headers.cookie = cookie
  if (origin) headers.origin = `http://127.0.0.1:${port}`
  const payload = body ? JSON.stringify(body) : undefined
  return new Promise((resolve, reject) => {
    const request = require('node:http').request({ host: '127.0.0.1', port, path: route, method, headers, agent: false, timeout: 120_000 }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data = text
        try { data = JSON.parse(text) } catch { /* non-JSON */ }
        resolve({ status: response.statusCode, data, headers: { get: name => [].concat(response.headers[name.toLowerCase()] ?? [])[0] ?? null } })
      })
    })
    request.on('timeout', () => request.destroy(new Error(`timeout ${method} ${route}`)))
    request.on('error', reject)
    request.end(payload)
  })
}

async function waitForServer() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try { if ((await http('GET', '/api/auth/me')).status === 401) return } catch { /* starting */ }
    await sleep(1000)
  }
  throw new Error(`Server did not start:\n${pm2(['logs', 'vyndb', '--nostream', '--lines', '60'])}`)
}

async function login(email, password) {
  const response = await http('POST', '/api/auth/login', { body: { email, password } })
  assert.equal(response.status, 200, `login ${email}`)
  return response.headers.get('set-cookie').split(';')[0]
}

async function release(cookie) {
  const response = await http('GET', '/api/settings/release?refresh=1', { cookie })
  assert.equal(response.status, 200)
  return response.data
}

async function waitForTerminal(cookie, jobId) {
  const terminal = ['completed', 'rolled-back', 'failed', 'manual-recovery-required']
  const seen = []
  for (let attempt = 0; attempt < 1200; attempt++) {
    try {
      const response = await http('GET', '/api/settings/release/install', { cookie })
      const status = response.data && response.data.status
      if (status && status.id === jobId) {
        if (seen.at(-1) !== status.phase) { seen.push(status.phase); log(`  phase ${status.phase}`) }
        if (terminal.includes(status.phase) && !status.locked) return { status, seen }
        if (status.phase === 'manual-recovery-required') return { status, seen }
      }
    } catch { /* restarting */ }
    await sleep(1000)
  }
  throw new Error(`Update did not finish; phases ${seen.join(' -> ')}`)
}

async function approve(cookie, tag, commit) {
  const preview = await http('POST', '/api/settings/release/preview', { cookie, body: { tag, commit } })
  assert.equal(preview.status, 200, JSON.stringify(preview.data))
  const started = await http('POST', '/api/settings/release/install', { cookie, body: { tag, commit, confirmation: tag } })
  assert.equal(started.status, 202, JSON.stringify(started.data))
  return { preview: preview.data, job: started.data.status }
}

async function main() {
  const baseCommit = prepareRepository()
  const base = publish('v9.0.0', `Base\n${MARKER}\n`)
  assert.equal(base.commit, baseCommit)
  assert.equal(base.files['release-version.json'], undefined)
  assert.ok(base.files['src/app/api/it-probe/route.ts'])

  log('installing v9.0.0 from the release package (no Git)')
  fs.mkdirSync(install)
  run('tar', ['-xzf', path.join(assets, 'v9.0.0', 'vyndb-source.tar.gz'), '-C', install])
  assert.ok(!fs.existsSync(path.join(install, '.git')))
  assert.equal(JSON.parse(fs.readFileSync(path.join(install, 'release-version.json'), 'utf8')).commit, baseCommit)
  writeUsers()
  log('npm ci')
  npm(['ci', '--no-audit', '--no-fund'], install)
  log('npm run build')
  npm(['run', 'build'], install, { NODE_ENV: 'production' })
  const drift = Object.entries(base.files).filter(([name, meta]) => sha(path.join(install, ...name.split('/'))) !== meta.sha256).map(([name]) => name)
  assert.deepEqual(drift, [], 'install and build must not modify packaged application files')

  log('installing an isolated PM2')
  fs.mkdirSync(tools)
  npm(['install', 'pm2@6', '--prefix', tools, '--no-audit', '--no-fund'], tools)
  pm2Cli = path.join(tools, 'node_modules', 'pm2', 'bin', 'pm2')
  port = LAUNCHER === 'npm' ? 3060 : await freePort()
  const pathEntry = process.platform === 'win32' ? tools : path.join(tools, 'node_modules', '.bin')
  env = {
    ...process.env, PM2_HOME: path.join(scratch, 'pm2-home'), PATH: `${pathEntry}${path.delimiter}${process.env.PATH || process.env.Path}`,
    NODE_ENV: 'production', VYNDB_PORT: String(port), VYNDB_UPDATES_ENABLED: 'true', VYNDB_UPDATES_WINDOWS_ACL_CONFIRMED: 'true',
    NODE_OPTIONS: `--require=${path.join(SOURCE, 'tests', 'update-mock-github.cjs')}`, VYNDB_TEST_GITHUB_STATE: stateFile,
  }
  delete env.Path
  const launch = LAUNCHER === 'npm'
    ? ['start', npmCli, '--name', 'vyndb', '--cwd', install, '--', 'start']
    : ['start', path.join(install, 'node_modules', 'next', 'dist', 'bin', 'next'), '--name', 'vyndb', '--cwd', install, '--', 'start', '-p', String(port)]
  pm2(launch)
  await waitForServer()
  log(`running on port ${port} (${LAUNCHER} launcher)`)

  const owner = await login('owner@it.local', 'owner-password')
  const helper = await login('helper@it.local', 'helper-password')
  const protectedFiles = ['.env.local', 'data/users.json', 'data/client-sentinel.json'].map(name => path.join(install, ...name.split('/')))
  const before = Object.fromEntries(protectedFiles.map(file => [file, sha(file)]))
  fs.writeFileSync(path.join(install, 'client-custom.txt'), 'client file')

  let info = await release(owner)
  assert.deepEqual([info.installed.source, info.installed.commit, info.installed.tag], ['manifest', baseCommit, 'v9.0.0'])
  assert.equal(info.update.status, 'current')
  let installState = (await http('GET', '/api/settings/release/install', { cookie: owner })).data
  assert.equal(installState.enabled, true, JSON.stringify(installState.disabledReasons))

  github.failApi = true; saveGitHub()
  info = await release(owner)
  assert.equal(info.update.status, 'failed')
  assert.match(info.update.message, /rate limiting/)
  github.failApi = false; saveGitHub()

  log('publishing v9.1.0')
  const nextCommit = commit('feature', {
    'src/app/api/it-probe/route.ts': probeRoute('two'), 'src/lib/it-added.ts': 'export const added = true\n', 'src/lib/it-obsolete.ts': null,
  })
  publish('v9.1.0', `Feature\n${MARKER}\n`)
  info = await release(owner)
  assert.equal(info.update.status, 'available')
  assert.equal(info.update.targetCommit, nextCommit)
  assert.deepEqual(info.update.files.map(file => `${file.status}:${file.filename}`).sort(),
    ['added:src/lib/it-added.ts', 'modified:src/app/api/it-probe/route.ts', 'removed:src/lib/it-obsolete.ts'])
  assert.deepEqual(info.update.maintenance, [])

  log('conflict: locally modified file blocks verification without changes')
  const probeFile = path.join(install, 'src', 'app', 'api', 'it-probe', 'route.ts')
  const original = fs.readFileSync(probeFile)
  fs.writeFileSync(probeFile, probeRoute('client-edit'))
  let response = await http('POST', '/api/settings/release/preview', { cookie: owner, body: { tag: 'v9.1.0', commit: nextCommit } })
  assert.equal(response.status, 409)
  assert.match(response.data.error, /Client file conflicts with release: src\/app\/api\/it-probe\/route\.ts/)
  assert.equal(fs.readFileSync(probeFile, 'utf8'), probeRoute('client-edit'))
  assert.ok(fs.existsSync(path.join(install, 'src', 'lib', 'it-obsolete.ts')))
  fs.writeFileSync(probeFile, original)

  log('authorization: only the super-admin, same origin, verified and confirmed')
  response = await http('POST', '/api/settings/release/preview', { cookie: helper, body: { tag: 'v9.1.0', commit: nextCommit } })
  assert.equal(response.status, 403)
  response = await http('POST', '/api/settings/release/install', { cookie: helper, body: { tag: 'v9.1.0', commit: nextCommit, confirmation: 'v9.1.0' } })
  assert.equal(response.status, 403)
  response = await http('POST', '/api/settings/release/preview', { cookie: owner, origin: false, body: { tag: 'v9.1.0', commit: nextCommit } })
  assert.equal(response.status, 403)
  response = await http('POST', '/api/settings/release/install', { cookie: owner, body: { tag: 'v9.1.0', commit: nextCommit, confirmation: 'v9.1.0' } })
  assert.equal(response.status, 409, 'installation requires a prior verification')
  response = await http('POST', '/api/settings/release/preview', { cookie: owner, body: { tag: 'v9.1.0', commit: nextCommit } })
  assert.equal(response.status, 200)
  assert.deepEqual(response.data.files.map(file => `${file.action}:${file.name}`).sort(),
    ['add:src/lib/it-added.ts', 'remove:src/lib/it-obsolete.ts', 'replace:release-version.json', 'replace:src/app/api/it-probe/route.ts'])
  response = await http('POST', '/api/settings/release/install', { cookie: owner, body: { tag: 'v9.1.0', commit: nextCommit, confirmation: 'yes' } })
  assert.equal(response.status, 400)
  assert.equal((await http('GET', '/api/it-probe')).data.version, 'one')

  log('installing v9.1.0')
  let { job } = await approve(owner, 'v9.1.0', nextCommit)
  let result = await waitForTerminal(owner, job.id)
  assert.equal(result.status.phase, 'completed', result.status.error)
  assert.deepEqual(result.seen.slice(-1), ['completed'])
  assert.equal((await http('GET', '/api/it-probe')).data.version, 'two')
  info = await release(owner)
  assert.deepEqual([info.installed.commit, info.installed.tag, info.update.status], [nextCommit, 'v9.1.0', 'current'])
  assert.ok(fs.existsSync(path.join(install, 'src', 'lib', 'it-added.ts')))
  assert.ok(!fs.existsSync(path.join(install, 'src', 'lib', 'it-obsolete.ts')))
  assert.equal(fs.readFileSync(path.join(install, 'client-custom.txt'), 'utf8'), 'client file')
  for (const file of protectedFiles.filter(file => !file.endsWith('users.json'))) assert.equal(sha(file), before[file], file)
  assert.equal(JSON.parse(fs.readFileSync(path.join(install, 'data', 'users.json'), 'utf8')).length, 2)
  const audit = fs.readdirSync(path.join(install, 'data')).filter(name => /audit/i.test(name))
  assert.ok(audit.some(name => /update\.approve/.test(fs.readFileSync(path.join(install, 'data', name), 'utf8'))), 'approval is audited')

  log('maintenance: dependency change and missing data-compatibility confirmation are blocked')
  const packageJson = fs.readFileSync(path.join(repo, 'package.json'), 'utf8')
  const dependencyCommit = commit('dependency', { 'package.json': packageJson.replace('"lint": "eslint"', '"lint": "eslint",\n    "it": "node -v"') })
  publish('v9.2.0', `Dependencies\n${MARKER}\n`)
  info = await release(owner)
  assert.equal(info.update.status, 'available')
  assert.match(info.update.maintenance.join(' '), /Dependency/)
  response = await http('POST', '/api/settings/release/preview', { cookie: owner, body: { tag: 'v9.2.0', commit: dependencyCommit } })
  assert.equal(response.status, 409)
  assert.match(response.data.error, /maintenance/)

  const brokenCommit = commit('broken build', { 'package.json': packageJson, 'src/app/api/it-probe/route.ts': `${probeRoute('three')}\nconst broken: number = 'not a number'\nexport const brokenValue = broken\n` })
  publish('v9.3.0', 'Unconfirmed release\n')
  info = await release(owner)
  assert.match(info.update.maintenance.join(' '), /not confirmed compatibility/)
  response = await http('POST', '/api/settings/release/preview', { cookie: owner, body: { tag: 'v9.3.0', commit: brokenCommit } })
  assert.equal(response.status, 409)

  log('installing v9.3.1 whose build fails: automatic rollback')
  publish('v9.3.1', `Broken build\n${MARKER}\n`)
  ;({ job } = await approve(owner, 'v9.3.1', brokenCommit))
  result = await waitForTerminal(owner, job.id)
  assert.equal(result.status.phase, 'rolled-back', JSON.stringify(result))
  assert.match(result.status.error, /build failed/i)
  assert.equal((await http('GET', '/api/it-probe')).data.version, 'two')
  info = await release(owner)
  assert.deepEqual([info.installed.commit, info.installed.tag], [nextCommit, 'v9.1.0'])
  assert.equal(fs.readFileSync(probeFile, 'utf8'), probeRoute('two'))
  for (const file of protectedFiles.filter(file => !file.endsWith('users.json'))) assert.equal(sha(file), before[file], file)
  installState = (await http('GET', '/api/settings/release/install', { cookie: owner })).data
  assert.equal(installState.status.locked, false)

  log('ALL UPDATE INTEGRATION CHECKS PASSED')
}

async function cleanup() {
  if (pm2Cli && fs.existsSync(pm2Cli)) {
    try { pm2(['kill']) } catch (error) { console.error('pm2 kill failed', error.message) }
  }
  if (KEEP) return log(`kept ${scratch}`)
  for (let attempt = 0; attempt < 10; attempt++) {
    try { fs.rmSync(scratch, { recursive: true, force: true }); return } catch { await sleep(2000) }
  }
  console.error(`Could not remove ${scratch}`)
}

main().then(cleanup, async error => {
  console.error(error)
  try { if (pm2Cli) console.error(pm2(['logs', '--nostream', '--lines', '80'])) } catch { /* ignore */ }
  await cleanup()
  process.exitCode = 1
})
