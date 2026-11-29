const { test, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { applyUpdate, prepareUpdate, recoverUpdate, rollbackUpdate, validateManifest } = require('../src/lib/update-files.js')
const { runUpdate } = require('../src/lib/update-runner.js')

const body = 'Notes\nVYNDB_DATA_COMPATIBLE: true\n'
const app = 'src/app/page.tsx'
const removed = 'src/lib/old.ts'
const added = 'src/lib/new.ts'
const data = 'data/users.json'
const version = 'release-version.json'
let scratch
let root

const entry = content => {
  const buffer = Buffer.from(content)
  return { sha256: createHash('sha256').update(buffer).digest('hex'), size: buffer.length, executable: false }
}
const manifest = (commit, files, compatible = true) => ({
  commit: commit.repeat(40), date: '2026-11-19T10:20:30Z', dataCompatible: compatible,
  files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, entry(content)])),
})
const write = (name, content) => {
  const file = path.join(root, ...name.split('/'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
const read = name => fs.readFileSync(path.join(root, ...name.split('/')), 'utf8')
const installManifest = files => {
  const base = manifest('a', files)
  write(version, JSON.stringify(base) + '\n')
  return base
}
const failingDownload = async () => { throw new Error('download must not be called') }

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vyndb-update-test-'))
  root = path.join(scratch, 'install')
  fs.mkdirSync(root)
})
afterEach(() => {
  mock.restoreAll()
  fs.rmSync(scratch, { recursive: true, force: true })
})

test('updates only changed files, preserves client data and rolls back exactly', async () => {
  write(app, 'old app'); write(removed, 'old file'); write(data, 'client data'); write('.env.local', 'SECRET=x'); write('client-custom.txt', 'custom')
  const base = installManifest({ [app]: 'old app', [removed]: 'old file' })
  const target = manifest('b', { [app]: 'new app', [added]: 'new file' })
  const downloaded = { [app]: 'new app', [added]: 'new file' }
  const plan = await prepareUpdate(root, base, target, body, async name => Buffer.from(downloaded[name]))
  assert.deepEqual(plan.changes.map(change => change.name).sort(), [added, app, version, removed].sort())
  const transaction = applyUpdate(plan, path.join(scratch, 'backup'))

  assert.equal(read(app), 'new app')
  assert.equal(read(added), 'new file')
  assert.throws(() => read(removed))
  assert.equal(JSON.parse(read(version)).commit, 'b'.repeat(40))

  rollbackUpdate(transaction)
  assert.equal(read(app), 'old app')
  assert.equal(read(removed), 'old file')
  assert.throws(() => read(added))
  assert.equal(JSON.parse(read(version)).commit, 'a'.repeat(40))
  for (const [name, content] of [[data, 'client data'], ['.env.local', 'SECRET=x'], ['client-custom.txt', 'custom']]) assert.equal(read(name), content)
})

test('verification is read-only and stops on a client-modified affected file', async () => {
  write(app, 'client modification')
  const base = installManifest({ [app]: 'old' })
  await assert.rejects(prepareUpdate(root, base, manifest('b', { [app]: 'new' }), body, failingDownload), /Client file conflicts/)
  assert.equal(read(app), 'client modification')
  assert.equal(JSON.parse(read(version)).commit, base.commit)
})

test('blocks protected paths, dependency and migration changes, and unconfirmed data compatibility', async () => {
  const empty = installManifest({})
  for (const name of [data, '.env.local', 'package-lock.json', 'package.json', 'scripts/ensure-env.mjs', 'scripts/start-app.sh', 'ecosystem.config.cjs', 'migrations/001.sql', 'certs/server.pem']) {
    await assert.rejects(prepareUpdate(root, empty, manifest('b', { [name]: 'new' }), body, failingDownload), /maintenance|Invalid/, name)
  }
  await assert.rejects(prepareUpdate(root, empty, manifest('b', { [app]: 'new' }, false), body, failingDownload), /not been confirmed/)
  await assert.rejects(prepareUpdate(root, empty, manifest('b', { [app]: 'new' }), 'no marker', failingDownload), /not confirmed compatibility/)
})

test('rejects manifests containing client data or secrets even if they are unchanged', async () => {
  for (const name of [data, '.env.local', 'certs/server.pem', 'logs/server.log', 'nested/node_modules/module.js']) {
    const base = manifest('a', { [name]: 'private' })
    assert.throws(() => validateManifest(base), /Invalid release manifest: contains protected/)
    await assert.rejects(prepareUpdate(root, base, base, body, failingDownload), /Invalid release manifest: contains protected/)
  }
  assert.doesNotThrow(() => validateManifest(manifest('a', { 'scripts/start-app.sh': 'launcher', 'ecosystem.config.js': 'config' })))
})

test('rejects tampered downloads and files changed after verification', async () => {
  write(app, 'old')
  const base = installManifest({ [app]: 'old' })
  const target = manifest('b', { [app]: 'new' })
  await assert.rejects(prepareUpdate(root, base, target, body, async () => Buffer.from('bad')), /integrity verification/)
  const plan = await prepareUpdate(root, base, target, body, async () => Buffer.from('new'))
  write(app, 'changed after preparation')
  assert.throws(() => applyUpdate(plan, path.join(scratch, 'backup')), /changed during update preparation/)
  assert.equal(read(app), 'changed after preparation')
})

test('rollback never overwrites a client edit made after installation', async () => {
  write(app, 'old')
  const plan = await prepareUpdate(root, installManifest({ [app]: 'old' }), manifest('b', { [app]: 'new' }), body, async () => Buffer.from('new'))
  const transaction = applyUpdate(plan, path.join(scratch, 'backup'))
  write(app, 'new client edit')
  assert.throws(() => rollbackUpdate(transaction), /rollback was incomplete/)
  assert.equal(read(app), 'new client edit')
})

test('restores earlier replacements when a later file operation fails', async t => {
  write(app, 'old')
  const plan = await prepareUpdate(root, installManifest({ [app]: 'old' }), manifest('b', { [app]: 'new', [added]: 'added' }), body,
    async name => Buffer.from(name === app ? 'new' : 'added'))
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('new.ts')) throw new Error('simulated file failure')
    return rename(from, to)
  })
  assert.throws(() => applyUpdate(plan, path.join(scratch, 'backup')), /simulated file failure/)
  assert.equal(read(app), 'old')
  assert.throws(() => read(added))
})

test('recovers interrupted replacements from the journal but never touches protected paths', async () => {
  write(app, 'old'); write(removed, 'removed'); write(data, 'client data')
  const base = installManifest({ [app]: 'old', [removed]: 'removed' })
  const plan = await prepareUpdate(root, base, manifest('b', { [app]: 'new', [added]: 'added' }), body,
    async name => Buffer.from(name === app ? 'new' : 'added'))
  const backup = path.join(scratch, 'backup')
  applyUpdate(plan, backup)
  recoverUpdate(root, backup)
  assert.equal(read(app), 'old')
  assert.equal(read(removed), 'removed')
  assert.throws(() => read(added))
  assert.equal(JSON.parse(read(version)).commit, base.commit)

  const plan2 = await prepareUpdate(root, base, manifest('b', { [app]: 'new', [removed]: 'removed' }), body, async () => Buffer.from('new'))
  const backup2 = path.join(scratch, 'backup2')
  applyUpdate(plan2, backup2)
  const journalFile = path.join(backup2, 'journal.json')
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'))
  journal.changes[0].name = data
  fs.writeFileSync(journalFile, JSON.stringify(journal))
  assert.throws(() => recoverUpdate(root, backup2), /protected or unsupported paths/)
  assert.equal(read(data), 'client data')
})

function runnerFixture() {
  write(app, 'old'); write(data, 'client data')
  const base = installManifest({ [app]: 'old' })
  const target = manifest('b', { [app]: 'new' })
  const calls = []
  const healthy = []
  const runtime = {
    check: async () => { calls.push('check') },
    stop: async () => { calls.push('stop') },
    backupBuild: async () => { calls.push('backupBuild') },
    build: async () => { calls.push('build') },
    start: async () => { calls.push('start') },
    healthy: async commit => { calls.push(`healthy:${commit[0]}`); return healthy.length ? healthy.shift() : true },
    restoreBuild: async () => { calls.push('restoreBuild') },
  }
  const phases = []
  const options = {
    root, backupDir: path.join(scratch, 'backup'), base, target, releaseBody: body,
    download: async () => Buffer.from('new'), runtime, onStatus: async phase => { phases.push(phase) },
  }
  return { options, runtime, calls, phases, healthy, base, target }
}

test('worker run: backs up, applies, builds, restarts and health-checks', async () => {
  const { options, calls, phases } = runnerFixture()
  await runUpdate(options)
  assert.equal(read(app), 'new')
  assert.equal(read(data), 'client data')
  assert.deepEqual(calls, ['check', 'stop', 'backupBuild', 'build', 'start', 'healthy:b'])
  assert.deepEqual(phases, ['checking', 'stopping', 'backing-up', 'replacing-files', 'building', 'starting', 'completed'])
})

test('worker run: build failure restores files, metadata and the previous build', async () => {
  const { options, runtime, calls, phases, base } = runnerFixture()
  runtime.build = async () => { throw new Error('build failed') }
  await assert.rejects(runUpdate(options), /previous application was restored/)
  assert.equal(read(app), 'old')
  assert.equal(JSON.parse(read(version)).commit, base.commit)
  assert.ok(calls.includes('restoreBuild'))
  assert.equal(calls.at(-1), 'healthy:a')
  assert.equal(phases.at(-1), 'rolled-back')
})

test('worker run: failed health check stops the new app and restores the previous version', async () => {
  const { options, calls, phases, healthy } = runnerFixture()
  healthy.push(false, true)
  await assert.rejects(runUpdate(options), /previous application was restored/)
  assert.equal(read(app), 'old')
  assert.equal(calls.filter(call => call === 'stop').length, 2)
  assert.equal(phases.at(-1), 'rolled-back')
})

test('worker run: requires manual recovery when rollback is unsafe', async () => {
  const { options, runtime, calls, phases } = runnerFixture()
  runtime.build = async () => { throw Object.assign(new Error('build timed out'), { manualRecoveryRequired: true }) }
  await assert.rejects(runUpdate(options), /timed out/)
  assert.equal(read(app), 'new')
  assert.ok(!calls.includes('start'))
  assert.equal(phases.at(-1), 'manual-recovery-required')
})

test('worker run: stops before changing files when the app cannot be stopped', async () => {
  const { options, runtime, calls, phases } = runnerFixture()
  runtime.stop = async () => { throw new Error('stop failed') }
  await assert.rejects(runUpdate(options), /manual review/)
  assert.equal(read(app), 'old')
  assert.ok(!calls.includes('backupBuild'))
  assert.equal(phases.at(-1), 'manual-recovery-required')
})
