import { formatBytes } from '../../lib/format'
import { useVisible } from '../../lib/hooks'
import { pressureLabel, useHistory, useLatestSample, useProcesses, type HistoryRange } from '../../lib/system'
import type { SystemSample } from '../../types'
import { StackBar } from '../telemetry'
import { BigNum, Led, Spinner, Tile, TileLabel } from '../ui'
import { HistoryChart } from './HistoryChart'
import { ProcessTable } from './ProcessTable'

/** Activity Monitor's memory categories, in stacking order. */
export function memoryParts(s: SystemSample): { label: string; value: number; className: string }[] {
  return [
    { label: 'App', value: s.mem_app_bytes, className: 'bg-signal' },
    { label: 'Wired', value: s.mem_wired_bytes, className: 'bg-fg' },
    { label: 'Compressed', value: s.mem_compressed_bytes, className: 'bg-warn' },
    { label: 'Cached', value: s.mem_cached_bytes, className: 'bg-[#5a5e55]' }
  ]
}

export function pressureLed(p: number | undefined): 'live' | 'warn' | 'fault' | 'off' {
  return p === 1 ? 'live' : p === 2 ? 'warn' : p === 4 ? 'fault' : 'off'
}

export function MemoryTab({ range }: { range: HistoryRange }) {
  const latest = useLatestSample()
  const history = useHistory(range)
  const visible = useVisible()
  const procs = useProcesses(visible)
  if (!latest) return <Spinner className="m-4" />
  const pressure = pressureLabel(latest.pressure)
  const parts = memoryParts(latest)
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-3">
        <Tile className="gap-3 px-[18px] py-4">
          <TileLabel
            right={
              <span className={`flex items-center gap-1.5 ${pressure.className}`}>
                <Led color={pressureLed(latest.pressure)} /> PRESSURE {pressure.label.toUpperCase()}
              </span>
            }
          >
            Memory
          </TileLabel>
          <BigNum value={formatBytes(latest.mem_used_bytes)} unit={`of ${formatBytes(latest.mem_total_bytes)} used`} className="text-[40px]" />
          <StackBar parts={parts} total={latest.mem_total_bytes} className="h-3.5" />
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10.5px] uppercase tracking-[0.06em] text-mute">
            {[...parts, { label: 'Free', value: latest.mem_free_bytes, className: 'bg-[#1c1e1b]' }].map((p) => (
              <span key={p.label} className="flex items-center gap-1.5">
                <i className={`inline-block h-[7px] w-[7px] rounded-[1px] ${p.className}`} />
                {p.label} <span className="text-fg">{formatBytes(p.value)}</span>
              </span>
            ))}
          </div>
        </Tile>
        <Tile className="gap-3 px-[18px] py-4">
          <TileLabel>Swap</TileLabel>
          <BigNum
            value={formatBytes(latest.swap_used_bytes)}
            unit={`of ${formatBytes(latest.swap_total_bytes)}`}
            className={`text-[40px] ${latest.swap_used_bytes > 0 ? 'text-warn' : ''}`}
          />
          <p className="text-[12.5px] text-mute">
            Swap is memory macOS moved to disk. When it grows while a model runs, generation slows down; unload a model or quit apps.
          </p>
        </Tile>
      </div>
      <Tile className="px-[18px] py-4">
        <div className="grid grid-cols-2 gap-6">
          <HistoryChart
            label="Memory used"
            values={history.map((p) => p.mem_used_bytes)}
            max={latest.mem_total_bytes}
            format={formatBytes}
          />
          <HistoryChart label="Swap used" values={history.map((p) => p.swap_used_bytes)} format={formatBytes} stroke="#ffc53d" />
        </div>
      </Tile>
      <Tile className="px-[18px] py-4">
        <TileLabel className="mb-1">Top processes by memory</TileLabel>
        {procs.data ? <ProcessTable processes={procs.data} sort="mem" limit={10} /> : <Spinner className="m-2" />}
      </Tile>
    </div>
  )
}
