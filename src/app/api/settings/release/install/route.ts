import { NextRequest, NextResponse } from 'next/server'
import { appendAudit } from '@/lib/audit-store'
import { isSameOriginRequest, requireRole, requireSuperAdmin } from '@/lib/auth'
import { consumeVerification, errorMessage, hasRecentVerification, installDisabledReasons, parseReleaseIdentity, readInstalledManifest } from '@/lib/release-install'
import { readStatus, startJob } from '@/lib/update-job.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const disabledReasons = installDisabledReasons()
  try {
    return NextResponse.json({ enabled: disabledReasons.length === 0, disabledReasons, status: readStatus(process.cwd()) }, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    console.error('[update-status]', error)
    return NextResponse.json({ enabled: false, disabledReasons, error: 'Unable to read update status. Check the server log.' }, { status: 503 })
  }
}

// Explicit super-admin approval: requires a recent read-only verification of the same release
// and a typed confirmation of the release tag, then hands off to an independent PM2 worker.
export async function POST(req: NextRequest) {
  const session = await requireSuperAdmin(req)
  if (session instanceof NextResponse) return session
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: 'Invalid request origin.' }, { status: 403 })
  const disabledReasons = installDisabledReasons()
  if (disabledReasons.length) return NextResponse.json({ error: disabledReasons.join(' ') }, { status: 503 })
  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  const identity = parseReleaseIdentity(body)
  if (!identity) return NextResponse.json({ error: 'Invalid release identity.' }, { status: 400 })
  if (body?.confirmation !== identity.tag) {
    return NextResponse.json({ error: 'Type the release tag exactly to approve installation.' }, { status: 400 })
  }
  const appId = Number(process.env.pm_id)
  const port = Number(process.env.VYNDB_PORT || '3060')
  if (!Number.isSafeInteger(appId) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return NextResponse.json({ error: 'Invalid application process configuration.' }, { status: 503 })
  }
  const root = process.cwd()
  let baseCommit: string
  try {
    baseCommit = readInstalledManifest(root).commit
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 409 })
  }
  if (!hasRecentVerification(root, { ...identity, baseCommit, by: session.id })) {
    return NextResponse.json({ error: 'Verify this release (read-only) within the last 15 minutes before approving installation.' }, { status: 409 })
  }
  try {
    consumeVerification(root)
    const status = startJob(root, { ...identity, baseCommit, appId, serverPid: process.pid, port, approvedBy: session.email })
    appendAudit({ actor: session.email, action: 'update.approve', resource: 'release', resourceId: identity.tag, success: true, details: { commit: identity.commit, baseCommit, job: status.id } }, req)
    return NextResponse.json({ status }, { status: 202, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[update-start]', error)
    appendAudit({ actor: session.email, action: 'update.approve', resource: 'release', resourceId: identity.tag, success: false, details: { error: errorMessage(error) } }, req)
    return NextResponse.json({ error: `Unable to confirm update startup. ${errorMessage(error)} Check update status and the server log before trying again.` }, { status: 409 })
  }
}
