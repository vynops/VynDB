// Manual recovery for an interrupted or uncertain update. Stop the application first:
//   pm2 stop vyndb && node scripts/update-recover.js --confirm && pm2 restart vyndb
const fs = require('node:fs')
const path = require('node:path')
const { stateDirectory, writeStatus, readStatus, readActiveJob, releaseLock } = require('../src/lib/update-job.js')
const { recoverUpdate } = require('../src/lib/update-files.js')

function main() {
  const confirm = process.argv.includes('--confirm')
  const root = fs.realpathSync(process.cwd())
  const state = stateDirectory(root, false)
  if (!state || !fs.existsSync(path.join(state, 'active'))) {
    console.log('No active or interrupted update was found.')
    return
  }
  let job = null
  try { job = readActiveJob(state) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const status = readStatus(root)
  const id = (job && job.id) || (status && status.id)
  const backup = id && /^[a-f0-9-]{36}$/.test(id) ? path.join(state, `backup-${id}`) : null
  const files = backup && fs.existsSync(path.join(backup, 'files', 'journal.json'))
  const build = backup && fs.existsSync(path.join(backup, 'previous-build'))
  console.log(JSON.stringify({ status, restoreFiles: Boolean(files), restoreBuild: Boolean(build) }, null, 2))
  if (!confirm) {
    console.log('Dry run only. Stop the application, then re-run with --confirm to restore the backup and release the lock.')
    return
  }
  if (files) recoverUpdate(root, path.join(backup, 'files'))
  if (build) {
    const current = path.join(root, '.next')
    if (fs.existsSync(current)) fs.renameSync(current, path.join(backup, `failed-build-${Date.now()}`))
    fs.renameSync(path.join(backup, 'previous-build'), current)
  }
  writeStatus(state, { id, tag: status && status.tag, commit: status && status.commit, phase: 'recovered-manually' })
  releaseLock(state)
  console.log('Previous files and build were restored. Restart the application and confirm it is healthy.')
}

try {
  main()
} catch (error) {
  console.error('[update-recover] Recovery stopped; no further changes were made.', error)
  process.exitCode = 1
}
