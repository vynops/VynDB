const { createHash } = require('node:crypto')
const { maintenanceReasons, isDataCompatible } = require('./update-policy.js')
const { validateManifest } = require('./update-files.js')

const REPOSITORY = 'vynops/VynDB'
const API = `https://api.github.com/repos/${REPOSITORY}`
const RELEASES = `https://github.com/${REPOSITORY}/releases/download`
const RAW = `https://raw.githubusercontent.com/${REPOSITORY}`
const ASSETS = { manifest: 'vyndb-manifest.json', checksums: 'vyndb-sha256.txt', source: 'vyndb-source.tar.gz' }
const MAX_MANIFEST = 5 * 1024 * 1024
const MAX_FILE = 10 * 1024 * 1024
const API_HOSTS = new Set(['api.github.com'])
const RELEASE_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const RAW_HOSTS = new Set(['raw.githubusercontent.com'])
const TAG = /^[a-z0-9._-]{1,128}$/i
const COMMIT = /^[a-f0-9]{40}$/i

function apiHeaders() {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
  const token = process.env.VYNDB_GITHUB_TOKEN
  if (token && /^[\w-]{20,255}$/.test(token)) headers.Authorization = `Bearer ${token}`
  return headers
}

async function getBytes(url, maxSize, allowedHosts, headers = { Accept: 'application/octet-stream' }) {
  let current = new URL(url)
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (current.protocol !== 'https:' || current.port || !allowedHosts.has(current.hostname)) {
      throw new Error('Release download redirected to an untrusted host')
    }
    const response = await fetch(current, {
      headers,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) throw new Error('Release download redirect is missing a destination')
      current = new URL(location, current)
      continue
    }
    if (!response.ok) {
      const error = new Error(`GitHub request failed (HTTP ${response.status})`)
      error.status = response.status
      throw error
    }
    const length = response.headers.get('content-length')
    if (length && (!/^\d+$/.test(length) || Number(length) > maxSize)) throw new Error('Release download is too large')
    const reader = response.body && response.body.getReader()
    if (!reader) return Buffer.alloc(0)
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxSize) {
          await reader.cancel()
          throw new Error('Release download is too large')
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  }
  throw new Error('Release download redirected too many times')
}

async function getJson(path) {
  const bytes = await getBytes(`${API}${path}`, MAX_MANIFEST, API_HOSTS, apiHeaders())
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error('GitHub returned invalid release information')
  }
}

function hasAsset(release, name) {
  return Array.isArray(release.assets) && release.assets.some(asset => asset && asset.name === name)
}

function isPublished(release) {
  return Boolean(release) && release.draft === false && release.prerelease === false &&
    typeof release.tag_name === 'string' && TAG.test(release.tag_name)
}

// Downloads the release manifest and verifies it against the published checksum file.
async function loadManifest(tag) {
  const assetBase = `${RELEASES}/${encodeURIComponent(tag)}`
  const checksums = (await getBytes(`${assetBase}/${ASSETS.checksums}`, 4096, RELEASE_HOSTS)).toString('utf8')
  const lines = checksums.split(/\r?\n/).filter(line => /^[a-f0-9]{64} [ *]vyndb-manifest\.json$/i.test(line))
  if (lines.length !== 1) throw new Error('Release manifest checksum is unavailable')
  const bytes = await getBytes(`${assetBase}/${ASSETS.manifest}`, MAX_MANIFEST, RELEASE_HOSTS)
  if (createHash('sha256').update(bytes).digest('hex') !== lines[0].slice(0, 64).toLowerCase()) {
    throw new Error('Release manifest checksum does not match')
  }
  let manifest
  try {
    manifest = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error('Release manifest is invalid')
  }
  validateManifest(manifest)
  return manifest
}

async function loadReleaseByTag(tag) {
  if (typeof tag !== 'string' || !TAG.test(tag)) throw new Error('Invalid release tag')
  const release = await getJson(`/releases/tags/${encodeURIComponent(tag)}`)
  if (!isPublished(release) || release.tag_name !== tag || !hasAsset(release, ASSETS.manifest) || !hasAsset(release, ASSETS.checksums)) {
    throw new Error('The release is unavailable or has no verified manifest')
  }
  return { release, manifest: await loadManifest(tag) }
}

async function loadLatestRelease(baseCommit, expectedTag, expectedCommit) {
  if (typeof baseCommit !== 'string' || !COMMIT.test(baseCommit) ||
      typeof expectedTag !== 'string' || !TAG.test(expectedTag) ||
      typeof expectedCommit !== 'string' || !COMMIT.test(expectedCommit)) {
    throw new Error('Invalid approved release identity')
  }
  const release = await getJson('/releases/latest')
  if (!isPublished(release) || release.tag_name !== expectedTag || typeof release.body !== 'string' ||
      !isDataCompatible(release.body) || !hasAsset(release, ASSETS.manifest) || !hasAsset(release, ASSETS.checksums)) {
    throw new Error('The approved release is no longer the latest release, lacks a verified manifest, or requires maintenance')
  }
  const comparison = await getJson(`/compare/${baseCommit}...${encodeURIComponent(expectedTag)}?per_page=100`)
  if (!comparison || comparison.status !== 'ahead' ||
      !comparison.head_commit || String(comparison.head_commit.sha).toLowerCase() !== expectedCommit.toLowerCase() ||
      !Array.isArray(comparison.files) || comparison.files.length >= 300 ||
      comparison.files.some(file => !file || typeof file.filename !== 'string' ||
        (file.previous_filename !== undefined && typeof file.previous_filename !== 'string'))) {
    throw new Error('The approved release changed or cannot be safely compared')
  }
  const reasons = maintenanceReasons(release.body, comparison.files)
  if (reasons.length) throw new Error(`The approved release requires separate maintenance: ${reasons.join(' ')}`)
  const manifest = await loadManifest(expectedTag)
  if (manifest.commit.toLowerCase() !== expectedCommit.toLowerCase() || manifest.dataCompatible !== true) {
    throw new Error('Release manifest does not match the approved release')
  }
  return {
    manifest,
    body: release.body,
    download: async (name, metadata) => {
      const encoded = name.split('/').map(encodeURIComponent).join('/')
      return getBytes(`${RAW}/${manifest.commit}/${encoded}`, Math.min(MAX_FILE, metadata.size), RAW_HOSTS)
    },
  }
}

module.exports = { REPOSITORY, API, ASSETS, getJson, isPublished, loadManifest, loadReleaseByTag, loadLatestRelease }
