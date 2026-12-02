import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { listUsers, createUser } from '@/lib/user-store'
import { appendAudit } from '@/lib/audit-store'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const users = listUsers().map(u => ({ id: u.id, email: u.email, name: u.name, role: u.role, active: u.active, superAdmin: u.superAdmin === true, lastLogin: u.lastLogin, createdAt: u.createdAt }))
  return NextResponse.json(users)
}

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { email, name, role, password } = await req.json()
  if (!email || !name || !role || !password) {
    return NextResponse.json({ error: 'email, name, role and password are required' }, { status: 400 })
  }
  const u = createUser({ email, name, role, password })
  appendAudit({ actor: auth.email, action: 'user.create', resource: 'user', resourceId: u.id, success: true, details: { email: u.email, role: u.role } }, req)
  return NextResponse.json({ id: u.id, email: u.email, name: u.name, role: u.role, active: u.active }, { status: 201 })
}
