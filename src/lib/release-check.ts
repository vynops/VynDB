import { maintenanceReasons, isDataCompatible } from './update-policy.js'
import { ASSETS, getJson, isPublished } from './update-source.js'

export interface ReleaseFile {
  filename: string
  status: string
  previous_filename?: string
}

export interface ReleaseSummary {
  tag: string
  name: string | null
  publishedAt: string | null
  url: string | null
  hasManifest: boolean
  dataCompatible: boolean
}

export type ReleaseCheck =
  | { status: 'current' | 'available'; release: ReleaseSummary; targetCommit: string | null; files: ReleaseFile[]; maintenance: string[] }
  | { status: 'unknown'; release?: ReleaseSummary; message: string }
  | { status: 'unavailable' | 'failed'; message: string }

type GitHubRelease = {
  tag_name: string; name?: string | null; published_at?: string | null; html_url?: string | null; body?: string | null
  draft?: boolean; prerelease?: boolean; assets?: { name?: string }[]
}

function httpStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? Number((error as { status: unknown }).status) : null
}

function failure(error: unknown, what: string): ReleaseCheck {
  const status = httpStatus(error)
  const hint = status === 403 || status === 429 ? ' GitHub may be rate limiting this server; set VYNDB_GITHUB_TOKEN or retry later.' : ''
  return { status: 'failed', message: `${what} failed${status ? ` (HTTP ${status})` : ''}.${hint}` }
}

export async function checkRelease(commit: string | null): Promise<ReleaseCheck> {
  let raw: GitHubRelease
  try {
    raw = await getJson('/releases/latest')
  } catch (error) {
    if (httpStatus(error) === 404) return { status: 'unavailable', message: 'No published release was found, or the repository is inaccessible.' }
    return failure(error, 'GitHub release check')
  }
  if (!isPublished(raw)) return { status: 'failed', message: 'GitHub returned an invalid latest release.' }
  const release: ReleaseSummary = {
    tag: raw.tag_name,
    name: typeof raw.name === 'string' ? raw.name : null,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    url: typeof raw.html_url === 'string' ? raw.html_url : null,
    hasManifest: Array.isArray(raw.assets) && [ASSETS.manifest, ASSETS.checksums].every(name => raw.assets!.some(asset => asset?.name === name)),
    dataCompatible: isDataCompatible(raw.body ?? ''),
  }
  if (!commit || !/^[a-f0-9]{40}$/i.test(commit)) {
    return { status: 'unknown', release, message: 'The installed commit is unavailable, so it cannot be compared with the release.' }
  }

  let comparison: { status?: string; head_commit?: { sha?: string }; files?: ReleaseFile[] }
  try {
    comparison = await getJson(`/compare/${commit}...${encodeURIComponent(release.tag)}?per_page=100`)
  } catch (error) {
    if (httpStatus(error) === 404) {
      return { status: 'unknown', release, message: 'The installed commit was not found in the published repository history.' }
    }
    return failure(error, 'GitHub comparison')
  }
  const files = comparison.files
  if (!Array.isArray(files) || files.some(file => !file || typeof file.filename !== 'string' || typeof file.status !== 'string')) {
    return { status: 'failed', message: 'GitHub returned an invalid comparison.' }
  }
  if (comparison.status === 'behind' || comparison.status === 'diverged') {
    return { status: 'unknown', release, message: 'The installed commit is newer than, or diverges from, the latest release.' }
  }
  if (comparison.status !== 'ahead' && comparison.status !== 'identical') {
    return { status: 'failed', message: 'GitHub returned an unexpected comparison status.' }
  }
  if (files.length >= 300) {
    return { status: 'unknown', release, message: 'The release has too many changes to display a complete file list.' }
  }
  const maintenance = comparison.status === 'identical' ? [] : maintenanceReasons(raw.body ?? '', files)
  if (comparison.status === 'ahead' && !release.hasManifest) maintenance.push('The release has no verified file manifest.')
  return {
    status: comparison.status === 'identical' ? 'current' : 'available',
    release,
    targetCommit: typeof comparison.head_commit?.sha === 'string' ? comparison.head_commit.sha : null,
    files: files.map(file => ({ filename: file.filename, status: file.status, ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}) })),
    maintenance,
  }
}
