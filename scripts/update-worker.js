const fs = require('node:fs')
const path = require('node:path')
const { stateDirectory, writeStatus, readStatus, readActiveJob, releaseLock } = require('../src/lib/update-job.js')
const { loadLatestRelease } = require('../src/lib/update-source.js')
const { createRuntime } = require('../src/lib/update-pm2.js')
const { runUpdate } = require('../src/lib/update-runner.js')
const { VERSION_FILE } = require('../src/lib/update-files.js')

function validJob(job, id) {
  return job && job.id === id && /^[a-f0-9-]{36}$/.test(job.id) &&
    /^[a-f0-9]{40}$/i.test(job.baseCommit) && /^[a-f0-9]{40}$/i.test(job.commit) &&
    /^[a-z0-9._-]{1,128}$/i.test(job.tag) && /^[a-f0-9]{64}$/.test(job.healthToken) &&
    Number.isSafeInteger(job.appId) && Number.isSafeInteger(job.serverPid) && Number.isSafeInteger(job.port)
}

async function main() {
  const root = fs.realpathSync(process.cwd())
  const state = stateDirectory(root, false)
  if (!state) throw new Error('Update state directory is unavailable')
  const job = readActiveJob(state)
  if (!validJob(job, process.argv[2])) throw new Error('Invalid update job')
  const identity = { id: job.id, tag: job.tag, commit: job.commit, approvedBy: job.approvedBy }
  const previous = readStatus(root)
  if (!previous || previous.id !== job.id || previous.phase !== 'queued') {
    writeStatus(state, { ...identity, phase: 'manual-recovery-required', error: 'An interrupted update requires manual recovery' })
    throw new Error('An interrupted update requires manual recovery')
  }
  let phase = 'queued'
  const report = async (next, error) => {
    writeStatus(state, { ...identity, phase: next, ...(error ? { error: String(error).slice(0, 1000) } : {}) })
    phase = next
  }
  try {
    await report('checking')
    const metadata = path.join(root, VERSION_FILE)
    const stat = fs.lstatSync(metadata)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5 * 1024 * 1024) throw new Error('Invalid installed release metadata')
    const base = JSON.parse(fs.readFileSync(metadata, 'utf8'))
    if (base.commit !== job.baseCommit) throw new Error('Installed release changed after approval')
    const release = await loadLatestRelease(job.baseCommit, job.tag, job.commit)
    const runtime = createRuntime({ root, appId: job.appId, serverPid: job.serverPid, port: job.port, healthToken: job.healthToken })
    await runUpdate({ root, backupDir: path.join(state, `backup-${job.id}`), base, target: release.manifest,
      releaseBody: release.body, download: release.download, runtime, onStatus: report })
  } catch (error) {
    console.error('[update-worker]', error)
    const message = error && error.cause ? `${error.message}: ${error.cause.message || error.cause}` : error && error.message
    if (phase === 'checking' || phase === 'queued') await report('failed', message)
    else if (phase !== 'rolled-back' && phase !== 'manual-recovery-required') await report('manual-recovery-required', message)
    else await report(phase, message)
  }
  if (phase === 'completed' || phase === 'rolled-back' || phase === 'failed') {
    try {
      releaseLock(state)
    } catch (error) {
      await report('manual-recovery-required', 'The update lock could not be released')
      throw error
    }
  }
}

main().catch(error => {
  console.error('[update-worker] Status or cleanup failed; manual review is required.', error)
  process.exitCode = 1
})
