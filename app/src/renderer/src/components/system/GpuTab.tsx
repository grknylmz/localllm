import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from '../../api'
import { formatBytes } from '../../lib/format'
import { footprint, useGpuUsage } from '../../lib/hooks'
import { useHistory, useLatestSample, type HistoryRange } from '../../lib/system'
import { MemoryMap } from '../telemetry'
import { BigNum, Button, ErrorText, KvRow, Spinner, Tile, TileLabel } from '../ui'
import { HistoryChart, pct } from './HistoryChart'

export function GpuTab({ range }: { range: HistoryRange }) {
  const latest = useLatestSample()
  const history = useHistory(range)
  const { used, budget, loaded } = useGpuUsage()
  const [error, setError] = useState<string | null>(null)
  if (!latest) return <Spinner className="m-4" />
  const fmtPct = (n: number | null) => (n == null ? '—' : pct(n))

  async function eject(id: string) {
    setError(null)
    try {
      await api.post(`/api/models/${id}/unload`)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3">
        <Tile className="gap-3 px-[18px] py-4">
          <TileLabel>GPU utilization</TileLabel>
          <BigNum value={latest.gpu_pct == null ? '—' : latest.gpu_pct.toFixed(0)} unit="%" className="text-[48px]" />
          <div className="divide-y divide-dashed divide-[#22251f]">
            <KvRow k="RENDERER">{fmtPct(latest.gpu_renderer_pct)}</KvRow>
            <KvRow k="TILER">{fmtPct(latest.gpu_tiler_pct)}</KvRow>
            <KvRow k="IN USE (DRIVER)">{formatBytes(latest.gpu_mem_bytes)}</KvRow>
            <KvRow k="RESERVED BY MODELS">
              {formatBytes(used)} / {formatBytes(budget)}
            </KvRow>
          </div>
        </Tile>
        <Tile className="px-[18px] py-4">
          <HistoryChart
            label="GPU utilization"
            values={history.map((p) => p.gpu_pct ?? 0)}
            max={100}
            format={pct}
            stroke="#d6ff3d"
            height={140}
          />
        </Tile>
      </div>
      <Tile className="gap-3 px-[18px] py-4">
        <TileLabel right={<Link to="/settings">CHANGE GPU LIMIT →</Link>}>GPU budget · loaded models</TileLabel>
        <MemoryMap models={loaded} budget={budget} />
        <ErrorText>{error}</ErrorText>
        {loaded.length === 0 && <div className="text-[13px] text-mute">No model loaded.</div>}
        {loaded.map((m) => {
          const proc = latest.models.find((u) => u.model_id === m.id)
          return (
            <div key={m.id} className="flex items-center gap-3 border-t border-dashed border-[#22251f] pt-2.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px]">{m.display_name}</div>
                <div className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
                  RESERVED {formatBytes(footprint(m).total)}
                  {proc && ` · RSS ${formatBytes(proc.rss_bytes)} · CPU ${proc.cpu_pct.toFixed(0)}% · PID ${proc.pid}`}
                </div>
              </div>
              <Button size="sm" onClick={() => void eject(m.id)}>
                Eject
              </Button>
            </div>
          )
        })}
      </Tile>
    </div>
  )
}
