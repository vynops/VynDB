import { timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { readActiveJob, stateDirectory } from '@/lib/update-job.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000)

// Used only by the update worker: proves the restarted process serves this installation and build.
export function GET(req: NextRequest) {
  const token = req.headers.get('x-vyndb-update-token')
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return new NextResponse(null, { status: 404 })
  try {
    const state = stateDirectory(process.cwd(), false)
    if (!state) return new NextResponse(null, { status: 404 })
    const job = readActiveJob(state)
    if (typeof job.healthToken !== 'string' || !/^[a-f0-9]{64}$/.test(job.healthToken) ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(job.healthToken, 'hex'))) {
      return new NextResponse(null, { status: 404 })
    }
    return NextResponse.json({ pid: process.pid, commit: process.env.VYNDB_BUILD_COMMIT, startedAt: STARTED_AT }, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[update-health]', error)
    return new NextResponse(null, { status: 404 })
  }
}
