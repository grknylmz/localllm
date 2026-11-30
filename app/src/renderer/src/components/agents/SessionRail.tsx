import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { api, errorMessage } from '../../api'
import { markSeen, useAgentView, useArenas, useDiscardArena, useKeepLane } from '../../lib/agents'
import { formatDuration } from '../../lib/format'
import { useNow } from '../../lib/hooks'
import type { AgentSession, Arena, ArenaLane } from '../../types'
import { Icon } from '../Icon'
import { Button, ErrorText, Led } from '../ui'
import type { LaunchInitial } from './LaunchForm'

type LedColor = 'live' | 'warn' | 'signal' | 'off' | 'fault' | 'hollow'

/** Led color, pulse and label for a session's activity. */
export function activityLed(s: AgentSession): { color: LedColor; pulse: boolean; label: string } {
  switch (s.activity) {
    case 'working':
      return { color: 'live', pulse: true, label: 'working' }
    case 'attention':
      return { color: 'warn', pulse: true, label: 'needs you' }
    case 'starting':
      return { color: 'signal', pulse: false, label: 'starting' }
    case 'idle':
      return { color: 'off', pulse: false, label: 'idle' }
    case 'exited':
      return { color: s.exit_code ? 'fault' : 'hollow', pulse: false, label: s.exit_code != null ? `exit ${s.exit_code}` : 'exited' }
  }
}

/** Stops (after confirming, if running) and forgets a session. */
export function closeSession(s: AgentSession, qc: QueryClient): void {
  if (s.status === 'running' && !window.confirm(`Stop ${s.title}?`)) return
  void api.del(`/api/agents/sessions/${s.id}`).finally(() => qc.invalidateQueries({ queryKey: ['agent-sessions'] }))
}

/** "Relaunch with…" prefill for a session: same harness, model and folder, replacing it. */
export function relaunchOf(s: AgentSession): LaunchInitial {
  return { harness: s.harness, model: s.model_id ?? undefined, cwd: s.cwd, replace: s.id }
}

/** Shows a session in the focused pane, clearing its attention state. */
export function focusSession(s: AgentSession): void {
  useAgentView.getState().show(s.id)
  if (s.activity === 'attention') markSeen(s.id)
}

export function SessionRail({
  sessions,
  onRelaunch,
  onFollowUp
}: {
  sessions: AgentSession[]
  onRelaunch: (initial: LaunchInitial) => void
  onFollowUp: () => void
}) {
  const arenas = useArenas()
  const now = useNow(1000)
  const solo = sessions.filter((s) => s.arena_id === null)
  return (
    <div className="flex w-[248px] shrink-0 flex-col gap-3 overflow-y-auto pr-1">
      {(arenas.data ?? []).map((a) => (
        <ArenaGroup key={a.id} arena={a} sessions={sessions} now={now} onRelaunch={onRelaunch} onFollowUp={onFollowUp} />
      ))}
      <div>
        <div className="hud-label px-2 pb-1">Sessions</div>
        {solo.length === 0 && <div className="px-2 text-[12px] text-mute">None yet</div>}
        {solo.map((s) => (
          <SessionRow key={s.id} session={s} now={now} onRelaunch={onRelaunch} />
        ))}
      </div>
    </div>
  )
}

function ArenaGroup({
  arena: a,
  sessions,
  now,
  onRelaunch,
  onFollowUp
}: {
  arena: Arena
  sessions: AgentSession[]
  now: Date
  onRelaunch: (initial: LaunchInitial) => void
  onFollowUp: () => void
}) {
  const discard = useDiscardArena()
  const keep = useKeepLane()
  const showArena = useAgentView((s) => s.showArena)
  const ids = a.lanes.flatMap((l) => (l.session_id ? [l.session_id] : []))
  const error = discard.error ?? keep.error
  return (
    <div className="rounded-lg border border-line p-1.5">
      <div className="flex items-center gap-1 px-1">
        <span className="hud-label">Arena {a.id.slice(0, 8)}</span>
        <span className="ml-auto flex gap-0.5">
          <Button size="sm" variant="ghost" className="!h-6 !px-1.5" onClick={() => showArena(ids)}>
            Show
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="!h-6 !px-1.5"
            onClick={() => {
              showArena(ids)
              onFollowUp()
            }}
          >
            Follow up
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="!h-6 !px-1.5 hover:!text-fault"
            disabled={discard.isPending}
            onClick={() => window.confirm('Discard this arena? Its lanes, worktrees and branches are deleted.') && discard.mutate(a.id)}
          >
            Discard
          </Button>
        </span>
      </div>
      <div className="truncate px-1 pb-1 font-mono text-[10.5px] text-mute" title={a.prompt}>
        {a.prompt}
      </div>
      {a.lanes.map((l) => {
        const s = sessions.find((x) => x.id === l.session_id)
        const keepButton = (
          <Button
            size="sm"
            variant="ghost"
            className="!h-6 !px-1.5"
            disabled={keep.isPending}
            onClick={(e) => {
              e.stopPropagation()
              if (window.confirm(`Keep lane ${l.lane}? Its changes are staged in ${a.repo}; the other lanes are deleted.`)) {
                keep.mutate({ arena: a.id, lane: l.lane })
              }
            }}
          >
            Keep
          </Button>
        )
        return s ? (
          <SessionRow key={l.lane} session={s} now={now} onRelaunch={onRelaunch} label={<LaneLabel lane={l} />} extra={keepButton} />
        ) : (
          <div key={l.lane} className="flex items-center gap-2 rounded-md px-2 py-1.5">
            <Led color="hollow" />
            <LaneLabel lane={l} />
            <span className="ml-auto flex gap-0.5">
              <Button
                size="sm"
                variant="ghost"
                className="!h-6 !px-1.5"
                onClick={() =>
                  onRelaunch({ harness: l.harness, model: l.model_id ?? undefined, cwd: a.subdir ? `${l.worktree}/${a.subdir}` : l.worktree })
                }
              >
                Relaunch
              </Button>
              {keepButton}
            </span>
          </div>
        )
      })}
      {error && (
        <div className="mt-1">
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      )}
    </div>
  )
}

function LaneLabel({ lane: l }: { lane: ArenaLane }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1.5 font-mono text-[11.5px]">
      <span className="truncate">
        {l.lane} {l.harness}
      </span>
      {l.stats && (
        <span className="shrink-0 text-[10.5px]">
          <span className="text-live">+{l.stats.added}</span> <span className="text-fault">−{l.stats.removed}</span>
        </span>
      )}
    </span>
  )
}

function SessionRow({
  session: s,
  now,
  onRelaunch,
  label,
  extra
}: {
  session: AgentSession
  now: Date
  onRelaunch: (initial: LaunchInitial) => void
  /** Replaces the title (Arena lanes). */
  label?: ReactNode
  extra?: ReactNode
}) {
  const qc = useQueryClient()
  const shown = useAgentView((v) => v.panes.slice(0, v.layout).includes(s.id))
  const broadcast = useAgentView((v) => v.broadcastOpen)
  const targeted = useAgentView((v) => v.targets.includes(s.id))
  const toggleTarget = useAgentView((v) => v.toggleTarget)
  const led = activityLed(s)
  const end = s.ended_at ? new Date(s.ended_at) : now
  const elapsed = (end.getTime() - new Date(s.started_at).getTime()) / 1000
  const live = s.status === 'running'
  return (
    <div
      className={`group flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 ${shown ? 'bg-tile2' : 'hover:bg-tile2/60'}`}
      onClick={() => focusSession(s)}
      title={s.cwd}
    >
      {broadcast && live && s.kind === 'agent' && (
        <input
          type="checkbox"
          className="mt-0.5"
          checked={targeted}
          aria-label={`Send broadcasts to ${s.title}`}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleTarget(s.id)}
        />
      )}
      <Led color={led.color} pulse={led.pulse} className="mt-1.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {/* A button for keyboard focus; the click bubbles to the row. */}
          {label ?? <button className="min-w-0 truncate text-left text-[12.5px]">{s.title}</button>}
          <span className={`ml-auto shrink-0 font-mono text-[10px] ${s.activity === 'attention' ? 'text-warn' : 'text-mute'}`}>{led.label}</span>
        </div>
        <div className="flex items-center gap-2 font-mono text-[10.5px] text-mute">
          <span className="min-w-0 truncate">{s.model_name ?? s.harness}</span>
          <span className="shrink-0">{formatDuration(elapsed)}</span>
          <span className="ml-auto hidden shrink-0 items-center gap-0.5 group-hover:flex" onClick={(e) => e.stopPropagation()}>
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
        {extra && (
          <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
            {extra}
          </div>
        )}
      </div>
    </div>
  )
}
