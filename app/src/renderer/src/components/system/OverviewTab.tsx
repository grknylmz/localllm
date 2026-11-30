import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { formatBytes } from '../../lib/format'
import { useModels } from '../../lib/hooks'
import {
  LOW_DISK_BYTES,
  formatBps,
  pressureLabel,
  thermalLabel,
  useHistory,
  useLatestSample,
  type HistoryRange
} from '../../lib/system'
import { StackBar } from '../telemetry'
import { BigNum, Led, SegBar, Spinner, Tile, TileLabel } from '../ui'
import { HistoryChart, pct } from './HistoryChart'
import { memoryParts, pressureLed } from './MemoryTab'

function LinkTile({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="block min-w-0 transition-opacity hover:opacity-90">
      <Tile className="h-full gap-3 px-[18px] py-4 hover:border-line2">{children}</Tile>
    </Link>
  )
}

export function OverviewTab({ range }: { range: HistoryRange }) {
  const latest = useLatestSample()
  const history = useHistory(range)
  const models = useModels()
  if (!latest) return <Spinner className="m-4" />
  const pressure = pressureLabel(latest.pressure)
  const thermal = thermalLabel(latest.thermal)
  const lowDisk = latest.disk_free_bytes < LOW_DISK_BYTES
  const name = (id: string) => models.data?.find((m) => m.id === id)?.display_name ?? id
  return (
    <div className="grid grid-cols-3 gap-3">
      <LinkTile to="/system?tab=cpu">
        <TileLabel right="CPU →">Processor</TileLabel>
        <BigNum value={latest.cpu_pct.toFixed(0)} unit="%" className="text-[44px]" />
        <HistoryChart label="History" values={history.map((p) => p.cpu_pct)} max={100} format={pct} />
      </LinkTile>
      <LinkTile to="/system?tab=gpu">
        <TileLabel right="GPU →">Graphics</TileLabel>
        <BigNum value={latest.gpu_pct == null ? '—' : latest.gpu_pct.toFixed(0)} unit="%" className="text-[44px]" />
        <HistoryChart label="History" values={history.map((p) => p.gpu_pct ?? 0)} max={100} format={pct} stroke="#d6ff3d" />
      </LinkTile>
      <LinkTile to="/system?tab=memory">
        <TileLabel
          right={
            <span className={`flex items-center gap-1.5 ${pressure.className}`}>
              <Led color={pressureLed(latest.pressure)} /> {pressure.label.toUpperCase()}
            </span>
          }
        >
          Memory
        </TileLabel>
        <BigNum value={formatBytes(latest.mem_used_bytes)} unit={`/ ${formatBytes(latest.mem_total_bytes)}`} className="text-[44px]" />
        <StackBar parts={memoryParts(latest)} total={latest.mem_total_bytes} />
        <div className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
          SWAP <span className={latest.swap_used_bytes > 0 ? 'text-warn' : 'text-fg'}>{formatBytes(latest.swap_used_bytes)}</span>
        </div>
      </LinkTile>
      <LinkTile to="/system?tab=disk">
        <TileLabel right="DISK →">Disk</TileLabel>
        <BigNum
          value={formatBytes(latest.disk_free_bytes)}
          unit={`free of ${formatBytes(latest.disk_total_bytes)}`}
          className={`text-[44px] ${lowDisk ? 'text-warn' : ''}`}
        />
        <SegBar
          value={latest.disk_total_bytes ? 1 - latest.disk_free_bytes / latest.disk_total_bytes : 0}
          color={lowDisk ? 'bg-warn' : 'bg-signal'}
        />
        <div className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
          READ <span className="text-fg">{formatBps(latest.disk_read_bps)}</span> · WRITE{' '}
          <span className="text-fg">{formatBps(latest.disk_write_bps)}</span>
        </div>
      </LinkTile>
      <Tile className="gap-3 px-[18px] py-4">
        <TileLabel>Thermal state</TileLabel>
        <BigNum value={thermal.label} className={`text-[44px] ${thermal.className}`} />
        <p className="text-[12.5px] text-mute">
          {latest.thermal === 'serious' || latest.thermal === 'critical'
            ? 'macOS is throttling the CPU and GPU to cool down; generation slows until it recovers.'
            : 'macOS reports no thermal throttling.'}
        </p>
      </Tile>
      <LinkTile to="/system?tab=gpu">
        <TileLabel right={`${latest.models.length} LOADED`}>LocalLLM models</TileLabel>
        {latest.models.length === 0 && <div className="text-[13px] text-mute">No model loaded.</div>}
        {latest.models.map((m) => (
          <div key={m.model_id} className="flex items-center gap-2 border-t border-dashed border-[#22251f] pt-2 first:border-t-0">
            <Led />
            <span className="min-w-0 flex-1 truncate text-[13px]">{name(m.model_id)}</span>
            <span className="font-mono text-[10.5px] tabular-nums text-mute">
              CPU <span className="text-fg">{m.cpu_pct.toFixed(0)}%</span> · RSS <span className="text-fg">{formatBytes(m.rss_bytes)}</span>
            </span>
          </div>
        ))}
      </LinkTile>
    </div>
  )
}
