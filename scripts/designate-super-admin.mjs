// Designates one existing, active admin as the super-admin allowed to approve updates.
//   node scripts/designate-super-admin.mjs <admin-email>
// Run from the application directory as the application user. It never creates
// accounts or promotes non-admins, and refuses if a different super-admin exists.
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const email = (process.argv[2] || '').trim().toLowerCase()
if (!email) {
  console.error('Usage: node scripts/designate-super-admin.mjs <admin-email>')
  process.exit(1)
}
const file = path.join(process.cwd(), 'data', 'users.json')
const users = JSON.parse(readFileSync(file, 'utf8'))
if (!Array.isArray(users)) throw new Error('Invalid user store')
const auditFile = path.join(process.cwd(), 'data', 'audit-log.json')
let auditEntries = []
try {
  auditEntries = JSON.parse(readFileSync(auditFile, 'utf8'))
  if (!Array.isArray(auditEntries)) throw new Error('Invalid audit log')
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Unable to read audit log', { cause: error })
}
const target = users.find(user => typeof user?.email === 'string' && user.email.toLowerCase() === email)
if (!target || target.role !== 'admin' || target.active === false) {
  console.error('No active admin account with that email exists.')
  process.exit(1)
}
const existing = users.find(user => user.superAdmin === true && user !== target)
if (existing) {
  console.error(`A different super-admin is already designated (${existing.email}). Remove that designation first.`)
  process.exit(1)
}
if (target.superAdmin === true) {
  console.log(`${target.email} is already the super-admin.`)
  process.exit(0)
}
target.superAdmin = true
const temporary = `${file}.${randomUUID()}.tmp`
writeFileSync(temporary, JSON.stringify(users, null, 2), { encoding: 'utf8', mode: statSync(file).mode & 0o777, flag: 'wx' })
renameSync(temporary, file)
auditEntries.unshift({
  id: `audit-${Date.now()}-${randomUUID().slice(0, 8)}`,
  actor: (process.env.VYNDB_AUDIT_ACTOR || process.env.SUDO_USER || process.env.USER || 'system').slice(0, 254),
  action: 'user.super_admin.designate',
  resource: 'user',
  resourceId: target.id,
  success: true,
  details: { email: target.email },
  createdAt: new Date().toISOString(),
})
const auditTemporary = `${auditFile}.${randomUUID()}.tmp`
writeFileSync(auditTemporary, JSON.stringify(auditEntries.slice(0, 10_000), null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
renameSync(auditTemporary, auditFile)
console.log(`${target.email} is now the super-admin.`)
