import fs from 'fs'
import path from 'path'
import { isIP } from 'node:net'

export interface AuditEntry {
  id: string
  actor: string
  action: string
  resource: string
  resourceId?: string
  success: boolean
  details?: Record<string, unknown>
  ip?: string
  createdAt: string
}

const DATA_DIR = path.join(process.cwd(), 'data')
const AUDIT_FILE = path.join(DATA_DIR, 'audit-log.json')

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
}

export function loadAuditLog(): AuditEntry[] {
  ensureDir()
  if (!fs.existsSync(AUDIT_FILE)) return []
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'))
    if (!Array.isArray(entries)) throw new Error('Audit log must contain an array')
    return entries as AuditEntry[]
  } catch (error) {
    throw new Error('Unable to read audit log', { cause: error })
  }
}

export function getClientIp(request?: Pick<Request, 'headers'>): string | undefined {
  if (!request) return undefined

  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp && isIP(realIp)) return realIp

  const forwarded = request.headers.get('x-forwarded-for')?.split(',')
  const proxyIp = forwarded?.[forwarded.length - 1]?.trim()
  return proxyIp && isIP(proxyIp) ? proxyIp : undefined
}

export function appendAudit(entry: Omit<AuditEntry, 'id' | 'createdAt'>, request?: Pick<Request, 'headers'>): AuditEntry {
  const ip = request ? getClientIp(request) : entry.ip
  const next: AuditEntry = {
    ...entry,
    ...(ip ? { ip } : {}),
    id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
  }
  const entries = [next, ...loadAuditLog()].slice(0, 10_000)
  ensureDir()
  const tempFile = `${AUDIT_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tempFile, JSON.stringify(entries, null, 2), 'utf8')
  fs.renameSync(tempFile, AUDIT_FILE)
  return next
}