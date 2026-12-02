import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { updateUser, deleteUser, findUserById } from '@/lib/user-store'
import { appendAudit } from '@/lib/audit-store'

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const body = await req.json()
  const user = findUserById(id)
  if (!user) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (typeof body.active !== 'undefined') {
    if (typeof body.active !== 'boolean') {
      return NextResponse.json({ error: 'active must be a boolean' }, { status: 400 })
    }
    if (user.role === 'admin' || body.role === 'admin') {
      return NextResponse.json({ error: 'Admin accounts cannot be activated or deactivated' }, { status: 400 })
    }
  }
  if (user.superAdmin && typeof body.role !== 'undefined' && body.role !== 'admin') {
    return NextResponse.json({ error: 'The super-admin must remain an admin' }, { status: 400 })
  }
  const updated = updateUser(id, body)
  if (!updated) return NextResponse.json({ error: 'Update failed' }, { status: 500 })
  appendAudit({ actor: auth.email, action: 'user.update', resource: 'user', resourceId: id, success: true, details: { fields: Object.keys(body) } }, req)
  return NextResponse.json({ id: updated.id, email: updated.email, name: updated.name, role: updated.role, active: updated.active })
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const target = findUserById(id)
  if (target?.superAdmin) {
    return NextResponse.json({ error: 'The super-admin cannot be deleted' }, { status: 400 })
  }
  deleteUser(id)
  appendAudit({ actor: auth.email, action: 'user.delete', resource: 'user', resourceId: id, success: true, details: { email: target?.email } }, req)
  return NextResponse.json({ ok: true })
}
