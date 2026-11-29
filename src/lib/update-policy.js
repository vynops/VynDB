const DATA_COMPATIBLE_MARKER = /^VYNDB_DATA_COMPATIBLE: true\r?$/m

function isDataCompatible(releaseBody) {
  return DATA_COMPATIBLE_MARKER.test(releaseBody || '')
}

function isUnsafePath(path) {
  const parts = path.split('/')
  return path.startsWith('/') || path.includes('\\') || path.includes(':') || path.includes('\0') ||
    parts.some(part => !part || part === '.' || part === '..')
}

function isClientDataOrSecret(path) {
  return /^(data|backups|logs)(\/|$)/i.test(path) ||
    /(^|\/)(node_modules|\.git|\.next)(\/|$)/i.test(path) ||
    /(^|\/)(\.env(?:\..*)?|[^/]*\.(?:jsonl|key|pem|ppk|p12|pfx|crt))$/i.test(path)
}

// Client data, runtime configuration, secrets and secret/runtime bootstrap
// scripts are never changed by automatic installation.
function isProtectedPath(path) {
  return isClientDataOrSecret(path) ||
    /^(ecosystem\.config\.c?js|release-version\.json|scripts\/ensure-env\.mjs|scripts\/start-app\.sh)$/i.test(path)
}

function maintenanceReasons(releaseBody, files) {
  const paths = files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])])
  const reasons = []
  if (!isDataCompatible(releaseBody)) {
    reasons.push('The publisher has not confirmed compatibility with existing client data.')
  }
  if (paths.some(path => /(^|\/)(package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|\.npmrc|\.nvmrc)$/i.test(path))) {
    reasons.push('Dependency or package changes require separate maintenance.')
  }
  if (paths.some(path => /(^|\/)(migrations?|migrate)(\/|[._-]|$)/i.test(path))) {
    reasons.push('Migration changes require separate maintenance.')
  }
  if (paths.some(path => typeof path !== 'string' || isUnsafePath(path) || isProtectedPath(path))) {
    reasons.push('Protected client data, configuration, secrets or unsafe paths require separate maintenance.')
  }
  return reasons
}

module.exports = { maintenanceReasons, isDataCompatible, isProtectedPath, isClientDataOrSecret }
