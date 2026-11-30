import { useVisible } from '../../lib/hooks'
import { useHistory, useLatestSample, useProcesses, type HistoryRange } from '../../lib/system'
import { useEvents } from '../../store/events'
import type { CpuLevel } from '../../types'
import { BigNum, Spinner, Tile, TileLabel } from '../ui'
import { HistoryChart, pct } from './HistoryChart'
import { ProcessTable } from './ProcessTable'

function CoreBar({ value }: { value: number }) {
  const v = Math.max(0, Math.min(100, value))
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center gap-1" title={`${v.toFixed(0)}%`}>
      <div className="relative h-[96px] w-full overflow-hidden rounded-[3px] bg-[#1c1e1b]">
        <i className={`absolute inset-x-0 bottom-0 ${v > 90 ? 'bg-fault' : 'bg-signal'}`} style={{ height: `${v}%` }} />
      </div>
      <span className="font-mono text-[9.5px] tabular-nums text-mute">{v.toFixed(0)}</span>
    </div>
  )
}

export function CpuTab({ range }: { range: HistoryRange }) {
  const latest = useLatestSample()
  const topology = useEvents((s) => s.topology)
  const history = useHistory(range)
  const visible = useVisible()
  const procs = useProcesses(visible)
  if (!latest) return <Spinner className="m-4" />
  const levels: CpuLevel[] = topology.length > 0 ? topology : [{ name: 'CPU', cores: latest.cores.map((_, i) => i) }]
  return (
    <div className="flex flex-col gap-3">
      <Tile className="gap-4 px-[18px] py-4">
        <TileLabel right={`${latest.cores.length} CORES`}>CPU · per core</TileLabel>
        <BigNum value={latest.cpu_pct.toFixed(0)} unit="% ALL CORES" className="text-[40px]" />
        <div className="flex gap-6">
          {levels.map((l) => {
            const vals = l.cores.map((i) => latest.cores[i] ?? 0)
            const avg = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length)
            return (
              <div key={l.name} className="min-w-0" style={{ flex: l.cores.length }}>
                <div className="hud-label mb-2">
                  {l.name} · {l.cores.length} cores · avg {avg.toFixed(0)}%
                </div>
                <div className="flex gap-1">
                  {vals.map((v, i) => (
                    <CoreBar key={l.cores[i]} value={v} />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </Tile>
      <Tile className="px-[18px] py-4">
        <HistoryChart label="CPU" values={history.map((p) => p.cpu_pct)} max={100} format={pct} />
      </Tile>
      <Tile className="px-[18px] py-4">
        <TileLabel className="mb-1">Top processes by CPU</TileLabel>
        {procs.data ? <ProcessTable processes={procs.data} sort="cpu" limit={10} /> : <Spinner className="m-2" />}
      </Tile>
    </div>
  )
}
