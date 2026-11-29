'use client'

import { useEffect, useState } from 'react'
import useSWR from 'swr'
import { AlertTriangle, CheckCircle, ExternalLink, Info, Loader2, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'

type ReleaseFile = { filename: string; status: string; previous_filename?: string }
type ReleaseSummary = { tag: string; name: string | null; publishedAt: string | null; url: string | null; hasManifest: boolean; dataCompatible: boolean }
type ReleaseCheck = {
  status: 'current' | 'available' | 'unknown' | 'unavailable' | 'failed'
  message?: string
  release?: ReleaseSummary
  targetCommit?: string | null
  files?: ReleaseFile[]
  maintenance?: string[]
}
type ReleaseInfo = {
  installed: { commit: string | null; date: string | null; tag: string | null; source: string; dirty: boolean | null }
  update: ReleaseCheck
  checkedAt: string
}
type UpdateStatus = { id?: string; tag?: string; commit?: string; phase: string; error?: string; approvedBy?: string; updatedAt?: string; locked?: boolean } | null
type InstallInfo = { enabled: boolean; disabledReasons: string[]; status: UpdateStatus; error?: string }
type Plan = { tag: string; commit: string; baseCommit: string; files: { name: string; action: string }[] }

const TERMINAL = ['completed', 'rolled-back', 'failed', 'manual-recovery-required', 'recovered-manually']
const STATUS_STYLE: Record<ReleaseCheck['status'], string> = {
  current: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  available: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
  unknown: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  unavailable: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
  failed: 'bg-red-500/15 text-red-400 border-red-500/30',
}
const STATUS_LABEL: Record<ReleaseCheck['status'], string> = {
  current: 'Up to date', available: 'Update available', unknown: 'Unknown', unavailable: 'No release published', failed: 'Check failed',
}
const FILE_STYLE: Record<string, string> = { added: 'text-emerald-400', modified: 'text-sky-400', changed: 'text-sky-400', removed: 'text-red-400', renamed: 'text-amber-400' }

const jsonFetcher = async (url: string) => {
  const response = await fetch(url, { cache: 'no-store' })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
  return body
}

async function post(url: string, body: unknown) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}

const short = (commit?: string | null) => commit ? commit.slice(0, 12) : 'unknown'
const when = (value?: string | null) => value ? new Date(value).toLocaleString() : 'unknown'
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-xs py-1.5 border-b border-slate-800/60 last:border-0">
      <span className="text-slate-500">{label}</span>
      <span className="text-slate-200 font-mono text-right break-all">{children}</span>
    </div>
  )
}

export default function AboutPanel() {
  const { data: me } = useSWR<{ role?: string; superAdmin?: boolean }>('/api/auth/me', jsonFetcher)
  const { data: info, error: infoError, isLoading, mutate: refreshInfo } = useSWR<ReleaseInfo>('/api/settings/release', jsonFetcher, { revalidateOnFocus: false })
  const isAdmin = me?.role === 'admin'
  const [polling, setPolling] = useState(false)
  const { data: install, error: installError, mutate: refreshInstall } = useSWR<InstallInfo>(isAdmin ? '/api/settings/release/install' : null, jsonFetcher, {
    refreshInterval: polling ? 3000 : 0,
  })
  const [checking, setChecking] = useState(false)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)

  const status = install?.status ?? null
  const running = !!status && !TERMINAL.includes(status.phase)
  const locked = running || !!status?.locked
  // Keep polling while the server restarts (requests fail) until a terminal phase is reported.
  useEffect(() => {
    if (running) setPolling(true)
    else if (status && TERMINAL.includes(status.phase)) setPolling(false)
  }, [running, status])
  useEffect(() => { if (status?.phase === 'completed') void refreshInfo() }, [status?.phase, refreshInfo])

  const update = info?.update
  const release = update?.release
  const canVerify = !!me?.superAdmin && update?.status === 'available' && !!update.targetCommit && !locked

  async function checkNow() {
    setChecking(true)
    try { await refreshInfo(await jsonFetcher('/api/settings/release?refresh=1'), { revalidate: false }) } catch { await refreshInfo() } finally { setChecking(false) }
  }

  async function verify() {
    if (!release || !update?.targetCommit) return
    setVerifying(true); setActionError(null); setPlan(null); setConfirmation('')
    try { setPlan(await post('/api/settings/release/preview', { tag: release.tag, commit: update.targetCommit })) } catch (error) {
      setActionError(message(error))
    } finally { setVerifying(false) }
  }

  async function approve() {
    if (!plan || confirmation !== plan.tag) return
    if (!window.confirm(`Install ${plan.tag}? VynDB will stop, rebuild and restart. Changed files are backed up and rolled back automatically when safe.`)) return
    setInstalling(true); setActionError(null)
    try {
      await post('/api/settings/release/install', { tag: plan.tag, commit: plan.commit, confirmation })
      setPlan(null); setConfirmation(''); setPolling(true)
      await refreshInstall()
    } catch (error) {
      setActionError(message(error))
    } finally { setInstalling(false) }
  }

  const counts = (update?.files ?? []).reduce<Record<string, number>>((all, file) => ({ ...all, [file.status]: (all[file.status] ?? 0) + 1 }), {})

  return (
    <div className="rounded-2xl bg-[#0f1629] border border-slate-800 p-5 space-y-5">
      <h3 className="text-sm font-bold text-white flex items-center gap-2"><Info className="w-4 h-4 text-sky-400" /> About VynDB</h3>

      <section>
        <h4 className="text-xs font-semibold text-slate-300 mb-2">Installed version</h4>
        {isLoading && <p className="text-xs text-slate-500">Loading…</p>}
        {infoError && <p className="text-xs text-red-400">Unable to load version information: {message(infoError)}</p>}
        {info && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-1">
            <Row label="Release">{info.installed.tag || 'unknown'}</Row>
            <Row label="Commit">{short(info.installed.commit)}</Row>
            <Row label="Commit date">{when(info.installed.date)}</Row>
            <Row label="Source">{info.installed.source}{info.installed.dirty ? ' (uncommitted changes)' : ''}</Row>
          </div>
        )}
        {info && info.installed.source !== 'manifest' && (
          <p className="text-[11px] text-amber-400 mt-2">
            {info.installed.commit
              ? 'This installation was built from a Git checkout, not a release package. It has no trusted release-manifest baseline, so updates can be checked but not installed here.'
              : 'The installed version is unknown (no release manifest and no matching Git checkout at build time). Updates cannot be compared or installed.'}
          </p>
        )}
      </section>

      <section>
        <div className="flex items-center justify-between gap-2 mb-2">
          <h4 className="text-xs font-semibold text-slate-300">Latest published release</h4>
          <button onClick={checkNow} disabled={checking}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 text-xs text-slate-300 hover:text-white disabled:opacity-50">
            <RefreshCw size={12} className={cn(checking && 'animate-spin')} /> Check now
          </button>
        </div>
        {update && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn('text-[11px] px-2 py-0.5 rounded-full border', STATUS_STYLE[update.status])}>{STATUS_LABEL[update.status]}</span>
              {release && <span className="text-xs text-slate-200 font-mono">{release.tag}</span>}
              {release?.publishedAt && <span className="text-[11px] text-slate-500">published {when(release.publishedAt)}</span>}
              {release?.url && (
                <a href={release.url} target="_blank" rel="noreferrer" className="text-[11px] text-sky-400 hover:underline flex items-center gap-1">
                  Release notes <ExternalLink size={10} />
                </a>
              )}
            </div>
            {update.message && <p className="text-xs text-slate-400">{update.message}</p>}
            {update.targetCommit && <p className="text-[11px] text-slate-500 font-mono">Release commit {short(update.targetCommit)}</p>}
            {release && update.status === 'available' && (
              <p className="text-[11px] text-slate-500">
                Manifest: {release.hasManifest ? 'published' : 'missing'} · Data compatibility: {release.dataCompatible ? 'confirmed by publisher' : 'not confirmed'}
              </p>
            )}
            {info && <p className="text-[10px] text-slate-600">Checked {when(info.checkedAt)}</p>}
          </div>
        )}
      </section>

      {update?.files && update.files.length > 0 && (
        <section>
          <h4 className="text-xs font-semibold text-slate-300 mb-2">
            Changed files ({update.files.length}) <span className="font-normal text-slate-500">— {Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}</span>
          </h4>
          <ul className="max-h-56 overflow-y-auto rounded-xl border border-slate-800 bg-slate-900/40 p-2 space-y-0.5">
            {update.files.map(file => (
              <li key={`${file.status}:${file.filename}`} className="text-[11px] font-mono flex gap-2">
                <span className={cn('w-16 flex-shrink-0', FILE_STYLE[file.status] ?? 'text-slate-400')}>{file.status}</span>
                <span className="text-slate-300 break-all">{file.previous_filename ? `${file.previous_filename} → ` : ''}{file.filename}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {update?.maintenance && update.maintenance.length > 0 && (
        <section className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
          <p className="text-xs font-semibold text-amber-400 flex items-center gap-1.5 mb-1"><AlertTriangle size={12} /> Requires maintenance installation</p>
          <ul className="list-disc ml-5 text-[11px] text-amber-200 space-y-0.5">{update.maintenance.map(reason => <li key={reason}>{reason}</li>)}</ul>
          <p className="text-[11px] text-amber-200/70 mt-1">Automatic installation is blocked for this release.</p>
        </section>
      )}

      {isAdmin && (
        <section className="space-y-3">
          <h4 className="text-xs font-semibold text-slate-300 flex items-center gap-1.5"><ShieldCheck size={12} /> Installation</h4>
          {install && !install.enabled && (
            <div className="rounded-xl border border-slate-700 bg-slate-900/40 p-3">
              <p className="text-xs text-slate-300 mb-1">Installation is disabled on this server:</p>
              <ul className="list-disc ml-5 text-[11px] text-slate-400 space-y-0.5">{install.disabledReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
            </div>
          )}
          {installError && <p className="text-xs text-amber-400">Update status unavailable{polling ? ' (the server may be restarting)' : ''}: {message(installError)}</p>}

          {status && (
            <div className={cn('rounded-xl border p-3 text-xs space-y-1',
              status.phase === 'completed' ? 'border-emerald-500/30 bg-emerald-500/10' :
              status.phase === 'manual-recovery-required' || status.phase === 'failed' ? 'border-red-500/30 bg-red-500/10' : 'border-slate-700 bg-slate-900/40')}>
              <p className="text-slate-200 flex items-center gap-1.5">
                {running ? <Loader2 size={12} className="animate-spin" /> :
                  status.phase === 'completed' ? <CheckCircle size={12} className="text-emerald-400" /> : <XCircle size={12} className="text-red-400" />}
                Last update {status.tag && <span className="font-mono">{status.tag}</span>}: <strong>{status.phase}</strong>
              </p>
              {status.approvedBy && <p className="text-slate-500">Approved by {status.approvedBy} · updated {when(status.updatedAt)}</p>}
              {status.error && <p className="text-red-300 break-words">{status.error}</p>}
              {status.phase === 'manual-recovery-required' && (
                <p className="text-red-300">
                  The update could not be completed or rolled back automatically. Installation stays locked until an operator restores the server
                  (README “Version and updates”: <span className="font-mono">node scripts/update-recover.js</span>).
                </p>
              )}
              {status.phase === 'rolled-back' && <p className="text-slate-400">Changed files were restored and the previous version is running.</p>}
            </div>
          )}

          {me && !me.superAdmin && <p className="text-[11px] text-slate-500">Only one designated admin (the super-admin) can verify and approve installation. A server operator designates it with <code className="font-mono">node scripts/designate-super-admin.mjs &lt;admin-email&gt;</code>.</p>}

          {me?.superAdmin && update?.status === 'available' && (
            <div className="space-y-3">
              <button onClick={verify} disabled={!canVerify || verifying}
                className="flex items-center gap-2 px-4 py-2 rounded-xl border border-sky-500/40 text-sky-300 hover:bg-sky-500/10 disabled:opacity-50 text-xs font-semibold">
                {verifying ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />} Verify release (read-only)
              </button>
              {actionError && <p className="text-xs text-red-400 break-words">{actionError}</p>}
              {plan && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 space-y-2">
                  <p className="text-xs text-emerald-300">
                    Verified {plan.tag}: checksums match and no local conflicts. {plan.files.length} file(s) will change. No files have been modified.
                  </p>
                  <ul className="max-h-40 overflow-y-auto text-[11px] font-mono space-y-0.5">
                    {plan.files.map(file => <li key={file.name}><span className="text-slate-500 w-16 inline-block">{file.action}</span> <span className="text-slate-300">{file.name}</span></li>)}
                  </ul>
                  {install?.enabled ? (
                    <div className="space-y-2">
                      <label htmlFor="release-confirmation" className="text-[11px] text-slate-400 block">Type <span className="font-mono text-slate-200">{plan.tag}</span> to approve installation</label>
                      <input id="release-confirmation" value={confirmation} onChange={e => setConfirmation(e.target.value)} className="settings-input" autoComplete="off" />
                      <button onClick={approve} disabled={installing || confirmation !== plan.tag || locked}
                        className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white text-xs font-semibold">
                        {installing && <Loader2 size={12} className="animate-spin" />} Approve and install
                      </button>
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-400">Installation is disabled; verification only.</p>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
