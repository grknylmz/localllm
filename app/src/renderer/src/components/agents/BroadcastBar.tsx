import { useState, type RefObject } from 'react'
import { errorMessage } from '../../api'
import { sendInput, useAgentView } from '../../lib/agents'
import type { AgentSession } from '../../types'
import { Button, ErrorText, inputClass } from '../ui'

/** Types one message into several running agents at once. */
export function BroadcastBar({ sessions, inputRef }: { sessions: AgentSession[]; inputRef: RefObject<HTMLTextAreaElement | null> }) {
  const targets = useAgentView((v) => v.targets)
  const toggleTarget = useAgentView((v) => v.toggleTarget)
  const [text, setText] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [sending, setSending] = useState(false)
  const agents = sessions.filter((s) => s.kind === 'agent' && s.status === 'running')
  const chosen = agents.filter((s) => targets.includes(s.id))

  async function send() {
    if (!text.trim() || chosen.length === 0 || sending) return
    setSending(true)
    const results = await Promise.allSettled(chosen.map((s) => sendInput(s.id, text)))
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${chosen[i].title}: ${errorMessage(r.reason)}`] : []))
    setErrors(failed)
    if (failed.length === 0) setText('')
    setSending(false)
  }

  return (
    <div className="flex shrink-0 flex-col gap-1.5 rounded-lg border border-line bg-tile p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="hud-label mr-1">Broadcast</span>
        {agents.length === 0 && <span className="text-[12px] text-mute">No running agents</span>}
        {agents.map((s) => {
          const on = targets.includes(s.id)
          return (
            <button
              key={s.id}
              aria-pressed={on}
              onClick={() => toggleTarget(s.id)}
              className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${on ? 'border-signal text-signal' : 'border-line2 text-mute hover:text-fg'}`}
            >
              {s.title}
            </button>
          )
        })}
      </div>
      <div className="flex items-end gap-2">
        <textarea
          ref={inputRef}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
          placeholder="Message every selected agent (Enter sends, Shift+Enter for a new line)"
          className={inputClass('min-w-0 flex-1 resize-none font-mono text-[12px]')}
        />
        <Button variant="primary" disabled={!text.trim() || chosen.length === 0 || sending} onClick={() => void send()}>
          Send to {chosen.length}
        </Button>
      </div>
      {errors.length > 0 && (
        <ErrorText>
          {errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </ErrorText>
      )}
    </div>
  )
}
