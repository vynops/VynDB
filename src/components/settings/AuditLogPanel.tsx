'use client'

import useSWR from 'swr'
import { AlertTriangle, CheckCircle, Clock3, RefreshCw, XCircle } from 'lucide-react'

type AuditEntry = {
  id: string
  actor: string
  action: string
  resource: string
  resourceId?: string
  success: boolean
  createdAt: string
  ip?: string
}

const fetcher = async (url: string) => {
  const response = await fetch(url, { cache: 'no-store' })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
  return body as { entries: AuditEntry[] }
}

export default function AuditLogPanel() {
  const { data, error, isLoading, mutate } = useSWR('/api/audit?limit=100', fetcher, { revalidateOnFocus: false })
  const entries = data?.entries ?? []

  return (
    <section className="rounded-2xl bg-[#0f1629] border border-slate-800 overflow-hidden">
      <header className="p-5 flex items-center justify-between gap-3 border-b border-slate-800">
        <div>
          <h2 className="text-sm font-bold text-white flex items-center gap-2"><Clock3 className="w-4 h-4 text-sky-400" /> Audit Log</h2>
          <p className="text-xs text-slate-500 mt-1">Who did what, and when (last 100 entries)</p>
        </div>
        <button onClick={() => void mutate()} disabled={isLoading} aria-label="Refresh audit log"
          className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-50">
          <RefreshCw size={15} className={isLoading ? 'animate-spin' : ''} />
        </button>
      </header>

      {error ? (
        <div role="alert" className="p-5 flex items-center gap-2 text-sm text-red-300"><AlertTriangle size={16} /> Audit log unavailable: {error.message}</div>
      ) : isLoading ? (
        <p className="p-5 text-sm text-slate-400">Loading audit log…</p>
      ) : entries.length === 0 ? (
        <p className="p-5 text-sm text-slate-400">No audit entries recorded yet.</p>
      ) : (
        <div className="overflow-auto max-h-[60vh] overscroll-contain" tabIndex={0} aria-label="Audit log entries">
          <table className="w-full min-w-[42rem] text-left text-xs">
            <thead className="sticky top-0 z-10 text-slate-500 bg-[#131b30] shadow-[0_1px_0_0_rgb(30_41_59)]">
              <tr>
                <th className="px-4 py-3 font-medium">When</th>
                <th className="px-4 py-3 font-medium">Who</th>
                <th className="px-4 py-3 font-medium">Action</th>
                <th className="px-4 py-3 font-medium">Resource</th>
                <th className="px-4 py-3 font-medium">Result</th>
                <th className="px-4 py-3 font-medium">IP address</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {entries.map(entry => (
                <tr key={entry.id} className="text-slate-300 align-top">
                  <td className="px-4 py-3 whitespace-nowrap">{new Date(entry.createdAt).toLocaleString()}</td>
                  <td className="px-4 py-3 break-all">{entry.actor}</td>
                  <td className="px-4 py-3 font-mono">{entry.action}</td>
                  <td className="px-4 py-3">{entry.resource}{entry.resourceId ? <span className="block text-slate-500 font-mono mt-1 break-all">{entry.resourceId}</span> : null}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {entry.success
                      ? <span className="inline-flex items-center gap-1 text-emerald-400"><CheckCircle size={13} /> Success</span>
                      : <span className="inline-flex items-center gap-1 text-red-400"><XCircle size={13} /> Failed</span>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{entry.ip || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
