import { useState } from 'react'
import { errorMessage } from '../../api'
import { useVisible } from '../../lib/hooks'
import { useProcesses } from '../../lib/system'
import { ErrorText, Led, Spinner, Tile, TileLabel, inputClass } from '../ui'
import { Segmented } from './HistoryChart'
import { ProcessTable, type ProcessSort } from './ProcessTable'

export function ProcessesTab() {
  const visible = useVisible()
  const procs = useProcesses(visible)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [sort, setSort] = useState<ProcessSort>('cpu')
  const q = query.trim().toLowerCase()
  const rows = (procs.data ?? []).filter(
    (p) =>
      (scope === 'all' || p.user_owned) &&
      (!q || p.name.toLowerCase().includes(q) || (p.app ?? '').toLowerCase().includes(q) || String(p.pid) === q)
  )
  return (
    <Tile className="gap-3 px-[18px] py-4">
      <div className="flex items-center gap-3">
        <TileLabel>Processes</TileLabel>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search name, app or PID"
          className={inputClass('h-8 w-[240px] font-mono text-[12px]')}
        />
        <Segmented
          value={scope}
          onChange={setScope}
          options={[
            { value: 'mine', label: 'Mine' },
            { value: 'all', label: 'All' }
          ]}
        />
        <span className="ml-auto flex items-center gap-1.5 font-mono text-[10.5px] tracking-[0.04em] text-mute">
          <Led color={visible ? 'live' : 'off'} pulse={procs.isFetching} />
          {rows.length} of {procs.data?.length ?? 0} · every 2 s
        </span>
      </div>
      {procs.isPending && <Spinner className="m-2" />}
      {procs.isError && <ErrorText>{errorMessage(procs.error)}</ErrorText>}
      {procs.data && <ProcessTable processes={rows} sort={sort} onSort={setSort} />}
    </Tile>
  )
}
