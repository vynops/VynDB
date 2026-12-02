import { NextRequest, NextResponse } from 'next/server'
import { findUserByEmail, touchLastLogin, verifyPassword } from '@/lib/user-store'
import { createSession, sessionCookieName } from '@/lib/auth'
import { appendAudit } from '@/lib/audit-store'

export async function POST(req: NextRequest) {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    appendAudit({ actor: 'unknown', action: 'auth.login', resource: 'session', success: false, details: { reason: 'invalid_request' } }, req)
    return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
  }
  const email = typeof body === 'object' && body !== null && 'email' in body && typeof body.email === 'string'
    ? body.email.trim().toLowerCase().slice(0, 254)
    : ''
  const password = typeof body === 'object' && body !== null && 'password' in body && typeof body.password === 'string' ? body.password : ''
  const user = findUserByEmail(email)
  if (!user || !user.active || !verifyPassword(password, user.passwordHash, user.passwordSalt)) {
    appendAudit({ actor: email || 'unknown', action: 'auth.login', resource: 'session', success: false, details: { reason: 'invalid_credentials' } }, req)
    return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
  }
  touchLastLogin(user.id)
  const token = await createSession({ id: user.id, email: user.email, name: user.name, role: user.role })
  appendAudit({ actor: user.email, action: 'auth.login', resource: 'session', success: true }, req)
  const res = NextResponse.json({ ok: true })
  res.cookies.set(sessionCookieName(), token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 7 * 86400, path: '/',
  })
  return res
}
