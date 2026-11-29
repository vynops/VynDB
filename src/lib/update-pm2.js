const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

function findNodeCli(name, environment = process.env) {
  const search = (environment.PATH || environment.Path || '').split(path.delimiter).filter(Boolean)
  for (const directory of search) {
    const candidate = process.platform === 'win32'
      ? path.join(directory, 'node_modules', name, 'bin', name === 'npm' ? 'npm-cli.js' : 'pm2')
      : path.join(directory, name)
    try {
      const resolved = fs.realpathSync(candidate)
      if (!fs.statSync(resolved).isFile()) continue
      const firstLine = fs.readFileSync(resolved, 'utf8').split('\n', 1)[0]
      if (/^#!.*\bnode(?:\s|$)/.test(firstLine)) return resolved
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
  }
  throw new Error(`${name} Node CLI is unavailable`)
}

function parentPid(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
  } catch {
    return null
  }
}

// PM2 may run `npm start` -> sh -> next, so the server can be a descendant of the PM2 process.
function isSameOrDescendant(pid, ancestor, getParent = parentPid) {
  let current = pid
  for (let depth = 0; depth < 8 && Number.isSafeInteger(current) && current > 1; depth++) {
    if (current === ancestor) return true
    current = getParent(current)
  }
  return false
}

function realpathOrNull(file) {
  try {
    return fs.realpathSync(file)
  } catch {
    return null
  }
}

function createRuntime(options) {
  const root = fs.realpathSync(options.root)
  const appName = options.appName || 'vyndb'
  const { appId, serverPid, port } = options
  if (!Number.isSafeInteger(appId) || appId < 0 || !Number.isSafeInteger(serverPid) || serverPid <= 0 ||
      !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PM2 application identity')

  const pm2 = options.pm2Cli || findNodeCli('pm2')
  const npm = options.npmCli || findNodeCli('npm')
  const npmReal = realpathOrNull(npm)
  const getParent = options.getParent || parentPid
  const invoke = options.invoke || ((cli, args, timeout) => execFileSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  }))
  const pause = options.pause || (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
  const probe = options.probe || (async () => {
    if (typeof options.healthToken !== 'string' || !/^[a-f0-9]{64}$/.test(options.healthToken)) {
      throw new Error('Update health token is unavailable')
    }
    const response = await fetch(`http://127.0.0.1:${port}/api/settings/release/health`, {
      headers: { 'X-Vyndb-Update-Token': options.healthToken },
      redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(3000),
    })
    return response.ok ? response.json() : null
  })
  let startRequestedAt = 0

  // Accepted launchers: scripts/start-app.sh (ecosystem.config.js), `npm start`
  // with the stock `next start` script, or the Next.js CLI directly.
  function matchesInstallation(item) {
    if (!item.pm2_env || item.pm2_env.exec_mode !== 'fork_mode') return false
    if (realpathOrNull(item.pm2_env.pm_cwd) !== root) return false
    const execPath = realpathOrNull(item.pm2_env.pm_exec_path)
    if (!execPath) return false
    const args = Array.isArray(item.pm2_env.args) ? item.pm2_env.args : []
    if (execPath === realpathOrNull(path.join(root, 'scripts', 'start-app.sh'))) return true
    if (execPath === realpathOrNull(path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'))) return args[0] === 'start'
    if (!npmReal || execPath !== npmReal) return false
    if (!isDeepStrictEqual(args, ['start']) && !isDeepStrictEqual(args, ['run', 'start'])) return false
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
      return /^next start(?: -p \d{1,5})?$/.test(manifest && manifest.scripts && manifest.scripts.start)
    } catch {
      return false
    }
  }

  function app() {
    let processes
    try {
      processes = JSON.parse(invoke(pm2, ['jlist'], 30000))
    } catch (error) {
      throw new Error('Unable to inspect PM2 processes', { cause: error })
    }
    if (!Array.isArray(processes)) throw new Error('Invalid PM2 process list')
    const matches = processes.filter(item => item && item.pm_id === appId)
    const item = matches[0]
    if (matches.length !== 1 || item.name !== appName || !matchesInstallation(item)) {
      throw new Error('PM2 application identity does not match the installation')
    }
    return item
  }

  async function waitForStatus(expected) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const item = app()
      if (item.pm2_env.status === expected) return item
      await pause(1000)
    }
    throw new Error(`PM2 did not reach ${expected} status`)
  }

  function buildDirectory(sameDeviceAs) {
    const current = path.join(root, '.next')
    const stat = fs.lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== fs.statSync(sameDeviceAs).dev) {
      throw new Error('The existing build cannot be backed up safely')
    }
    return current
  }

  return {
    async check() {
      const item = app()
      if (item.pm2_env.status !== 'online' || !isSameOrDescendant(serverPid, item.pid, getParent)) {
        throw new Error('PM2 application changed since update approval')
      }
      buildDirectory(root)
    },
    async stop() {
      const item = app()
      if (item.pm2_env.status === 'stopped') return
      invoke(pm2, ['stop', String(appId)], 30000)
      await waitForStatus('stopped')
    },
    async backupBuild(backupDir) {
      fs.renameSync(buildDirectory(backupDir), path.join(backupDir, 'previous-build'))
    },
    async build() {
      try {
        invoke(npm, ['run', 'build'], 15 * 60 * 1000)
      } catch (error) {
        if (error.code === 'ETIMEDOUT' || error.signal) {
          const uncertain = new Error('Build termination could not be confirmed; manual recovery is required', { cause: error })
          uncertain.manualRecoveryRequired = true
          throw uncertain
        }
        throw new Error('Application build failed', { cause: error })
      }
    },
    async start() {
      app()
      startRequestedAt = Date.now()
      try {
        invoke(pm2, ['restart', String(appId)], 30000)
      } catch (error) {
        if (error.code === 'ETIMEDOUT' || error.signal) {
          const uncertain = new Error('PM2 restart could not be confirmed; manual recovery is required', { cause: error })
          uncertain.manualRecoveryRequired = true
          throw uncertain
        }
        throw error
      }
    },
    async healthy(commit) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const item = app()
        if (item.pm2_env.status === 'online' && item.pid > 0) {
          try {
            const result = await probe()
            if (result && result.commit === commit && Number(result.startedAt) >= startRequestedAt - 2000 &&
                isSameOrDescendant(result.pid, item.pid, getParent)) return true
          } catch {
            // The app may still be starting; the timeout is reported below.
          }
        }
        await pause(1000)
      }
      return false
    },
    async restoreBuild(backupDir) {
      const previous = path.join(backupDir, 'previous-build')
      const oldStat = fs.lstatSync(previous)
      if (!oldStat.isDirectory() || oldStat.isSymbolicLink()) throw new Error('Previous build backup is invalid')
      const current = path.join(root, '.next')
      try {
        const stat = fs.lstatSync(current)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Failed build directory is invalid')
        fs.renameSync(current, path.join(backupDir, 'failed-build'))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      fs.renameSync(previous, current)
    },
  }
}

module.exports = { findNodeCli, isSameOrDescendant, createRuntime }
