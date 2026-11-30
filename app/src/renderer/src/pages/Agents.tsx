import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ArenaForm } from '../components/agents/ArenaForm'
import { BroadcastBar } from '../components/agents/BroadcastBar'
import { ChangesPanel } from '../components/agents/ChangesPanel'
import { HarnessesPanel } from '../components/agents/HarnessesPanel'
import { LaunchForm, type LaunchInitial } from '../components/agents/LaunchForm'
import { Panes } from '../components/agents/Panes'
import { SessionRail } from '../components/agents/SessionRail'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { Button, Kbd, Modal, Spinner, Tile, TileLabel } from '../components/ui'
import { useAgentSessions, useAgentView, useArenas, useHarnesses, type PaneLayout } from '../lib/agents'

const LAYOUTS: PaneLayout[] = [1, 2, 4]

/** Mission Control: session rail, 1/2/4 terminal panes, git changes and broadcast. */
export default function AgentsPage() {
  const [params, setParams] = useSearchParams()
  const sessions = useAgentSessions()
  const arenas = useArenas()
  const harnesses = useHarnesses()
  const list = sessions.data ?? []
  const layout = useAgentView((v) => v.layout)
  const focusedId = useAgentView((v) => v.panes[v.focus])
  const changesOpen = useAgentView((v) => v.changesOpen)
  const broadcastOpen = useAgentView((v) => v.broadcastOpen)
  const { show, setLayout, toggleChanges, toggleBroadcast } = useAgentView.getState()
  // Non-null while the New agent modal is open.
  const [launch, setLaunch] = useState<LaunchInitial | null>(null)
  const [arenaOpen, setArenaOpen] = useState(false)
  const [harnessesOpen, setHarnessesOpen] = useState(false)
  const broadcastRef = useRef<HTMLTextAreaElement>(null)
  // Latest list for the keyboard handler without re-binding it on every refetch.
  const listRef = useRef(list)
  listRef.current = list

  const running = list.filter((s) => s.status === 'running').length
  const attention = list.filter((s) => s.activity === 'attention').length
  const empty = sessions.isSuccess && arenas.isSuccess && list.length === 0 && arenas.data.length === 0
  const configError = (harnesses.data ?? []).some((h) => h.config_error)
  const focused = list.find((s) => s.id === focusedId)

  // Deep links: `session` shows it, `model`/`new` open New agent, `arena` opens Arena.
  useEffect(() => {
    const session = params.get('session')
    const model = params.get('model')
    const isNew = params.get('new')
    const arena = params.get('arena')
    if (!session && !model && !isNew && !arena) return
    if (session) show(session)
    if (model) setLaunch({ model })
    else if (isNew) setLaunch({})
    if (arena) setArenaOpen(true)
    setParams(
      (p) => {
        for (const k of ['session', 'model', 'new', 'arena']) p.delete(k)
        return p
      },
      { replace: true }
    )
  }, [params, setParams, show])

  // Empty or stale panes take running sessions that aren't shown yet.
  useEffect(() => {
    if (!sessions.isSuccess) return
    const v = useAgentView.getState()
    const visible = v.panes.slice(0, v.layout)
    const known = new Set(list.map((s) => s.id))
    const stale = visible.some((p) => p !== null && !known.has(p))
    const spare = visible.includes(null) && list.some((s) => s.status === 'running' && !visible.includes(s.id))
    if (stale || spare) v.setLayout(v.layout, list)
  }, [list, sessions.isSuccess])

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!e.metaKey || e.altKey || e.ctrlKey) return
      const key = e.key.toLowerCase()
      if (key === 't') {
        if (e.shiftKey) setArenaOpen(true)
        else setLaunch({})
      } else if (!e.shiftKey && (key === '1' || key === '2' || key === '4')) {
        setLayout(Number(key) as PaneLayout, listRef.current)
      } else {
        return
      }
      e.preventDefault()
      e.stopPropagation()
    }
    // Capture phase: the focused terminal would otherwise take the keys.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [setLayout])

  const subtitle = (
    <>
      {running} running{attention > 0 && <span className="text-warn"> · {attention} needs you</span>}
    </>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Agents" subtitle={subtitle}>
        <div className="flex overflow-hidden rounded-lg border border-line2">
          {LAYOUTS.map((n) => (
            <button
              key={n}
              title={`${n} pane${n > 1 ? 's' : ''} (⌘${n})`}
              aria-pressed={layout === n}
              onClick={() => setLayout(n, list)}
              className={`h-7 w-7 font-mono text-[11px] ${layout === n ? 'bg-tile2 text-signal' : 'text-mute hover:text-fg'}`}
            >
              {n}
            </button>
          ))}
        </div>
        <Button size="sm" aria-pressed={changesOpen} className={changesOpen ? '!border-signal !text-signal' : ''} onClick={toggleChanges}>
          Changes
        </Button>
        <Button size="sm" aria-pressed={broadcastOpen} className={broadcastOpen ? '!border-signal !text-signal' : ''} onClick={() => toggleBroadcast(list)}>
          Broadcast
        </Button>
        <Button size="sm" className="relative" onClick={() => setHarnessesOpen(true)}>
          Harnesses
          {configError && <span className="absolute -right-1 -top-1 h-[7px] w-[7px] rounded-full bg-warn" />}
        </Button>
        <Button size="sm" variant="accent" onClick={() => setArenaOpen(true)}>
          Arena
        </Button>
        <Button size="sm" variant="primary" onClick={() => setLaunch({})}>
          New agent <Kbd className="!border-[#090a09]/30 !text-[#090a09]">⌘T</Kbd>
        </Button>
      </PageHeader>

      {sessions.isPending ? (
        <div className="m-auto">
          <Spinner />
        </div>
      ) : empty ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto">
          <Tile className="w-full max-w-[640px] px-[18px] py-4">
            <TileLabel icon={<Icon name="terminal" className="h-3.5 w-3.5" />}>New agent</TileLabel>
            <div className="mt-3">
              <LaunchForm onStarted={() => setLaunch(null)} />
            </div>
            <div className="mt-2 flex justify-end">
              <Button size="sm" variant="ghost" onClick={() => setArenaOpen(true)}>
                Or start an Arena →
              </Button>
            </div>
          </Tile>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3">
          <SessionRail sessions={list} onRelaunch={setLaunch} onFollowUp={() => window.setTimeout(() => broadcastRef.current?.focus(), 0)} />
          <Panes sessions={list} onRelaunch={setLaunch} />
          {changesOpen && focused && <ChangesPanel key={focused.id} sessionId={focused.id} />}
        </div>
      )}
      {broadcastOpen && !empty && <BroadcastBar sessions={list} inputRef={broadcastRef} />}

      {launch && (
        <Modal title={launch.replace ? 'Relaunch with…' : 'New agent'} onClose={() => setLaunch(null)}>
          <LaunchForm initial={launch} onStarted={() => setLaunch(null)} />
        </Modal>
      )}
      {arenaOpen && (
        <Modal title="Arena" width="max-w-2xl" onClose={() => setArenaOpen(false)}>
          <ArenaForm onDone={() => setArenaOpen(false)} />
        </Modal>
      )}
      {harnessesOpen && <HarnessesPanel onClose={() => setHarnessesOpen(false)} />}
    </div>
  )
}
