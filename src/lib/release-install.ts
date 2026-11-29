import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { VERSION_FILE } from './update-files.js'
import { stateDirectory } from './update-job.js'

const VERIFICATION_TTL_MS = 15 * 60_000

export interface ReleaseIdentity { tag: string; commit: string }

export function installedRelease() {
  return {
    commit: process.env.VYNDB_BUILD_COMMIT || null,
    date: process.env.VYNDB_BUILD_DATE || null,
    tag: process.env.VYNDB_BUILD_TAG || null,
    source: process.env.VYNDB_BUILD_SOURCE || 'unknown',
    dirty: process.env.VYNDB_BUILD_DIRTY === 'true' ? true : process.env.VYNDB_BUILD_DIRTY === 'false' ? false : null,
  }
}

export function installDisabledReasons(): string[] {
  const reasons: string[] = []
  if (process.env.VYNDB_UPDATES_ENABLED !== 'true') reasons.push('Automatic installation is disabled (VYNDB_UPDATES_ENABLED is not "true").')
  if (process.env.NODE_ENV !== 'production') reasons.push('The application is not running a production build.')
  if (process.env.VYNDB_BUILD_SOURCE !== 'manifest' || !/^[a-f0-9]{40}$/i.test(process.env.VYNDB_BUILD_COMMIT || '')) {
    reasons.push('This installation has no trusted release-manifest baseline (install from a release package first).')
  }
  if (!/^\d+$/.test(process.env.pm_id || '')) reasons.push('The application is not running under PM2.')
  if (process.platform === 'win32' && process.env.VYNDB_UPDATES_WINDOWS_ACL_CONFIRMED !== 'true') {
    reasons.push('On Windows, VYNDB_UPDATES_WINDOWS_ACL_CONFIRMED must confirm the data directory permissions.')
  }
  return reasons
}

export function parseReleaseIdentity(body: unknown): ReleaseIdentity | null {
  if (!body || typeof body !== 'object') return null
  const { tag, commit } = body as Record<string, unknown>
  if (typeof tag !== 'string' || !/^[a-z0-9._-]{1,128}$/i.test(tag)) return null
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/i.test(commit)) return null
  return { tag, commit: commit.toLowerCase() }
}

// Reads the trusted baseline manifest and confirms it is the one the running build was made from.
export function readInstalledManifest(root: string) {
  const file = path.join(root, VERSION_FILE)
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5 * 1024 * 1024) throw new Error('Installed release metadata is invalid')
  const base = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (typeof base?.commit !== 'string' || base.commit.toLowerCase() !== (process.env.VYNDB_BUILD_COMMIT || '').toLowerCase()) {
    throw new Error('Installed release metadata does not match the running build')
  }
  return base
}

type Verification = ReleaseIdentity & { baseCommit: string; by: string; at: number }

export function recordVerification(root: string, verification: Omit<Verification, 'at'>) {
  const state = stateDirectory(root, true) as string
  const temporary = path.join(state, `verified-${randomUUID()}.tmp`)
  fs.writeFileSync(temporary, JSON.stringify({ ...verification, at: Date.now() }), { flag: 'wx', mode: 0o600 })
  fs.renameSync(temporary, path.join(state, 'verified.json'))
}

export function hasRecentVerification(root: string, expected: Omit<Verification, 'at'>): boolean {
  const state = stateDirectory(root, false)
  if (!state) return false
  try {
    const recorded = JSON.parse(fs.readFileSync(path.join(state, 'verified.json'), 'utf8')) as Verification
    return recorded.tag === expected.tag && recorded.commit === expected.commit &&
      recorded.baseCommit === expected.baseCommit && recorded.by === expected.by &&
      Date.now() - recorded.at >= 0 && Date.now() - recorded.at < VERIFICATION_TTL_MS
  } catch {
    return false
  }
}

export function consumeVerification(root: string) {
  const state = stateDirectory(root, false)
  if (state) fs.rmSync(path.join(state, 'verified.json'), { force: true })
}

export function errorMessage(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  while (current instanceof Error && parts.length < 3) {
    parts.push(current.message)
    current = (current as Error & { cause?: unknown }).cause
  }
  return (parts.join(': ') || 'Unknown error').slice(0, 600)
}
