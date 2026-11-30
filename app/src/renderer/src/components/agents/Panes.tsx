import { useQueryClient } from '@tanstack/react-query'
import { markSeen, useAgentView } from '../../lib/agents'
import type { AgentSession } from '../../types'
import { Icon } from '../Icon'
import { Led } from '../ui'
import type { LaunchInitial } from './LaunchForm'
import { activityLed, closeSession, relaunchOf } from './SessionRail'
import { Terminal } from './Terminal'

const GRID = { 1: '', 2: 'grid-cols-2', 4: 'grid-cols-2 grid-rows-2' } as const

/** 1, 2 or 4 terminals; the focused pane receives rail picks. */
export function Panes({ sessions, onRelaunch }: { sessions: AgentSession[]; onRelaunch: (initial: LaunchInitial) => void }) {
  const qc = useQueryClient()
  const layout = useAgentView((v) => v.layout)
  const panes = useAgentView((v) => v.panes)
  const focus = useAgentView((v) => v.focus)
  const setFocus = useAgentView((v) => v.setFocus)
  return (
    <div className={`grid min-h-0 min-w-0 flex-1 gap-2 ${GRID[layout]}`}>
      {panes.slice(0, layout).map((id, i) => {
        const s = sessions.find((x) => x.id === id)
        const focused = i === focus && layout > 1
        const frame = `flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border bg-base ${focused ? 'border-signal' : 'border-line'}`
        if (!s) {
          return (
            <div key={`empty-${i}`} className={`${frame} items-center justify-center text-[12.5px] text-mute`} onClick={() => setFocus(i)}>
              Pick a session in the rail
            </div>
          )
        }
        const led = activityLed(s)
        return (
          <div key={s.id} className={frame}>
            <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line px-2.5 font-mono text-[11px]" onMouseDown={() => setFocus(i)}>
              <Led color={led.color} pulse={led.pulse} />
              <span className="min-w-0 truncate text-fg" title={s.cwd}>
                {s.title}
              </span>
              {s.model_name && <span className="min-w-0 truncate text-mute">{s.model_name}</span>}
              <span className={`shrink-0 ${s.activity === 'attention' ? 'text-warn' : 'text-mute'}`}>{led.label}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-mute">
                {s.kind === 'agent' && (
                  <button className="hover:text-fg" title="Relaunch with…" aria-label={`Relaunch ${s.title} with…`} onClick={() => onRelaunch(relaunchOf(s))}>
                    <Icon name="refresh" className="h-3 w-3" />
                  </button>
                )}
                <button className="hover:text-fault" aria-label={`Close ${s.title}`} onClick={() => closeSession(s, qc)}>
                  <Icon name="x" className="h-3 w-3" />
                </button>
              </span>
            </div>
            <div className="min-h-0 flex-1 p-1.5">
              <Terminal
                key={s.id}
                sessionId={s.id}
                fontSize={layout === 1 ? 13 : 12}
                autoFocus={i === focus}
                onFocus={() => {
                  setFocus(i)
                  if (s.activity === 'attention') markSeen(s.id)
                }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}
