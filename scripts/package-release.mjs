// Packages a Git commit as a VynDB release: source tarball (with release-version.json)
// plus a per-file SHA-256 manifest. Clients install the tarball without Git.
//   node scripts/package-release.mjs <repository> <output.tar.gz> <manifest.json> [tag]
// VYNDB_RELEASE_BODY: release notes; the exact line `VYNDB_DATA_COMPATIBLE: true` marks
// the release as publisher-confirmed compatible with existing client data.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'

const [repository, output, manifestOutput, tagArgument] = process.argv.slice(2)
if (!repository || !output || !manifestOutput) {
  throw new Error('Usage: node scripts/package-release.mjs <repository> <output.tar.gz> <manifest.json> [tag]')
}
const require = createRequire(import.meta.url)
const { VERSION_FILE, validateManifest } = require('../src/lib/update-files.js')
const { isDataCompatible, isClientDataOrSecret } = require('../src/lib/update-policy.js')

const root = realpathSync(repository)
const target = resolve(output)
const tag = tagArgument || process.env.VYNDB_RELEASE_TAG || undefined
if (tag !== undefined && !/^[a-z0-9._-]{1,128}$/i.test(tag)) throw new Error('Invalid release tag')
if (existsSync(target) || existsSync(resolve(manifestOutput))) throw new Error('Output files already exist')
const staging = mkdtempSync(join(tmpdir(), 'vyndb-release-'))
let excluded = 0

function hashFiles(source, directory = source, files = Object.create(null)) {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name)
    const info = lstatSync(file)
    const releasePath = relative(source, file).split(sep).join('/')
    if (isClientDataOrSecret(releasePath)) {
      rmSync(file, { recursive: info.isDirectory() })
      excluded++
    } else if (info.isDirectory()) hashFiles(source, file, files)
    else if (info.isFile()) {
      files[releasePath] = {
        sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
        size: info.size,
        executable: process.platform !== 'win32' && Boolean(info.mode & 0o111),
      }
    } else {
      throw new Error('Release packages cannot contain symlinks or special files')
    }
  }
  return files
}

try {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}')
  const date = git('show', '-s', '--format=%cI', commit)
  const archive = join(staging, 'source.tar')
  const source = join(staging, 'source')
  mkdirSync(source)
  git('-c', 'core.autocrlf=false', 'archive', '--format=tar', `--output=${archive}`, commit)
  execFileSync('tar', ['-xf', archive, '-C', source], { stdio: 'inherit' })
  const manifest = { commit, date, ...(tag ? { tag } : {}), dataCompatible: isDataCompatible(process.env.VYNDB_RELEASE_BODY), files: hashFiles(source) }
  validateManifest(manifest)
  const text = JSON.stringify(manifest) + '\n'
  writeFileSync(join(source, VERSION_FILE), text, { flag: 'wx' })
  writeFileSync(resolve(manifestOutput), text, { flag: 'wx' })
  execFileSync('tar', ['-czf', target, '-C', source, '.'], { stdio: 'inherit' })
  if (excluded) console.log(`Excluded ${excluded} protected client data, runtime or secret entries`)
  console.log(`Packaged release ${tag || '(untagged)'} at ${commit} with ${Object.keys(manifest.files).length} files`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
