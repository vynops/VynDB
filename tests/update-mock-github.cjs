// Test-only GitHub stand-in, loaded with NODE_OPTIONS="--require <this file>" by
// tests/update-integration.cjs. It serves real packaged release assets and Git blobs
// from a local repository so the isolated instance never contacts GitHub.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const stateFile = process.env.VYNDB_TEST_GITHUB_STATE
const realFetch = globalThis.fetch
const API = '/repos/vynops/VynDB'

function git(repo, args, encoding = 'utf8') {
  return execFileSync('git', args, { cwd: repo, encoding, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const notFound = () => json({ message: 'Not Found' }, 404)

function releaseJson(tag, release) {
  return {
    tag_name: tag, name: tag, draft: false, prerelease: false, body: release.body,
    html_url: `https://github.com/vynops/VynDB/releases/tag/${tag}`, published_at: release.publishedAt,
    assets: release.assets.map(name => ({ name })),
  }
}

function compare(state, base, tag) {
  const release = state.releases[tag]
  if (!release) return notFound()
  try { git(state.repo, ['cat-file', '-e', `${base}^{commit}`]) } catch { return notFound() }
  const head = release.commit
  const ancestor = (a, b) => { try { git(state.repo, ['merge-base', '--is-ancestor', a, b]); return true } catch { return false } }
  const status = base === head ? 'identical' : ancestor(base, head) ? 'ahead' : ancestor(head, base) ? 'behind' : 'diverged'
  const kinds = { A: 'added', M: 'modified', D: 'removed', R: 'renamed', T: 'changed' }
  const files = base === head ? [] : git(state.repo, ['diff', '--name-status', '-M', base, head]).split('\n').filter(Boolean).map(line => {
    const [code, first, second] = line.split('\t')
    return code[0] === 'R' ? { filename: second, previous_filename: first, status: 'renamed' } : { filename: first, status: kinds[code[0]] || 'modified' }
  })
  return json({ status, head_commit: { sha: head }, files })
}

globalThis.fetch = async function mockedGitHub(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  const hosts = ['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'raw.githubusercontent.com']
  if (url.protocol !== 'https:' || !hosts.includes(url.hostname)) return realFetch(input, init)
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const pathname = decodeURIComponent(url.pathname)

  if (url.hostname === 'api.github.com') {
    if (state.failApi) return json({ message: 'API rate limit exceeded' }, 403)
    if (pathname === `${API}/releases/latest`) return state.latest ? json(releaseJson(state.latest, state.releases[state.latest])) : notFound()
    const byTag = pathname.match(/^\/repos\/vynops\/VynDB\/releases\/tags\/(.+)$/)
    if (byTag) return state.releases[byTag[1]] ? json(releaseJson(byTag[1], state.releases[byTag[1]])) : notFound()
    const comparison = pathname.match(/^\/repos\/vynops\/VynDB\/compare\/([a-f0-9]{40})\.\.\.(.+)$/)
    if (comparison) return compare(state, comparison[1], comparison[2])
    return notFound()
  }
  if (url.hostname === 'github.com') {
    const asset = pathname.match(/^\/vynops\/VynDB\/releases\/download\/([^/]+)\/([^/]+)$/)
    if (!asset) return notFound()
    // Real GitHub redirects asset downloads to a separate host.
    return new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com/assets/${asset[1]}/${asset[2]}` } })
  }
  if (url.hostname === 'release-assets.githubusercontent.com') {
    const asset = pathname.match(/^\/assets\/([^/]+)\/([^/]+)$/)
    const file = asset && path.join(state.assets, asset[1], asset[2])
    return file && fs.existsSync(file) ? new Response(fs.readFileSync(file)) : notFound()
  }
  const blob = pathname.match(/^\/vynops\/VynDB\/([a-f0-9]{40})\/(.+)$/)
  if (!blob) return notFound()
  try { return new Response(git(state.repo, ['show', `${blob[1]}:${blob[2]}`], 'buffer')) } catch { return notFound() }
}
