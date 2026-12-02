import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest, sessionCookieName } from '@/lib/auth'
import { appendAudit } from '@/lib/audit-store'

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (session) appendAudit({ actor: session.email, action: 'auth.logout', resource: 'session', success: true }, req)
  const res = NextResponse.json({ ok: true })
  res.cookies.set(sessionCookieName(), '', { maxAge: 0, path: '/' })
  return res
}
