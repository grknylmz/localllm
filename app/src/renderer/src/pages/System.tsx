import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { CpuTab } from '../components/system/CpuTab'
import { DiskTab } from '../components/system/DiskTab'
import { OptimizePanel } from '../components/system/OptimizePanel'
import { GpuTab } from '../components/system/GpuTab'
import { Segmented } from '../components/system/HistoryChart'
import { MemoryTab } from '../components/system/MemoryTab'
import { OverviewTab } from '../components/system/OverviewTab'
import { ProcessesTab } from '../components/system/ProcessesTab'
import { formatDuration } from '../lib/format'
import { useNow, useSystem } from '../lib/hooks'
import { HISTORY_RANGES, type HistoryRange } from '../lib/system'
import { useEvents } from '../store/events'

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'cpu', label: 'CPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'gpu', label: 'GPU' },
  { id: 'disk', label: 'Disk' },
  { id: 'processes', label: 'Processes' }
] as const

type TabId = (typeof TABS)[number]['id']

export default function SystemPage() {
  const [params, setParams] = useSearchParams()
  const system = useSystem()
  const topology = useEvents((s) => s.topology)
  const now = useNow()
  const tab: TabId = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'overview'
  const range: HistoryRange = HISTORY_RANGES.find((r) => r === params.get('range')) ?? '10m'
  const [optimizing, setOptimizing] = useState(false)

  function set(key: string, value: string) {
    setParams(
      (p) => {
        const next = new URLSearchParams(p)
        next.set(key, value)
        return next
      },
      { replace: true }
    )
  }

  const chip = (system.data?.chip ?? '').replace(/^Apple\s+/i, '').toUpperCase()
  const cores = topology.map((l) => `${l.cores.length} ${l.name.toUpperCase()}`).join(' + ')
  // Daemon uptime, advanced locally since the info was fetched.
  const uptime = system.data && system.data.uptime_secs + (now.getTime() - system.dataUpdatedAt) / 1000
  const subtitle = [chip, cores, uptime != null && `UP ${formatDuration(uptime)}`].filter(Boolean).join(' · ')

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="System" subtitle={subtitle}>
        <button
          type="button"
          data-optimize
          onClick={() => setOptimizing(true)}
          title="Let a local model analyze this Mac and clean up"
          className="inline-flex h-[30px] items-center gap-1.5 rounded-lg bg-live px-3 text-[12.5px] font-semibold text-[#090a09] transition hover:brightness-110"
        >
          <Icon name="sparkle" className="h-3.5 w-3.5" strokeWidth={2} />
          Optimize
        </button>
        {tab !== 'processes' && (
          <Segmented value={range} onChange={(r) => set('range', r)} options={HISTORY_RANGES.map((r) => ({ value: r, label: r.toUpperCase() }))} />
        )}
      </PageHeader>
      {optimizing && <OptimizePanel onClose={() => setOptimizing(false)} />}
      <nav className="flex shrink-0 gap-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => set('tab', t.id)}
            className={`rounded-lg px-3 py-1.5 text-[13px] transition-colors ${
              t.id === tab ? 'bg-tile2 text-fg' : 'text-[#b7b9b2] hover:bg-tile2/60'
            }`}
          >
            {t.label}
          </button>
        ))}
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'overview' && <OverviewTab range={range} />}
        {tab === 'cpu' && <CpuTab range={range} />}
        {tab === 'memory' && <MemoryTab range={range} />}
        {tab === 'gpu' && <GpuTab range={range} />}
        {tab === 'disk' && <DiskTab range={range} />}
        {tab === 'processes' && <ProcessesTab />}
      </div>
    </div>
  )
}
