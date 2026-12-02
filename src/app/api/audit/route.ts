import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadAuditLog } from '@/lib/audit-store'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const requestedLimit = Number(new URL(req.url).searchParams.get('limit') ?? 100)
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.floor(requestedLimit), 1), 1000) : 100
  try {
    return NextResponse.json({ entries: loadAuditLog().slice(0, limit) })
  } catch (error) {
    console.error('[audit] Unable to load audit log', error)
    return NextResponse.json({ error: 'Audit log is unavailable' }, { status: 500 })
  }
}