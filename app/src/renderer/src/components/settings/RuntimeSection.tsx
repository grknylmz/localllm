import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { api, errorMessage } from '../../api'
import type { Settings } from '../../types'
import { Icon } from '../Icon'
import { useSettings } from '../RuntimeHints'
import { Button, ErrorText, Spinner, Tile, TileLabel } from '../ui'

const IDLE_CHOICES: { minutes: number; label: string }[] = [
  { minutes: 0, label: 'Never' },
  { minutes: 5, label: '5 minutes' },
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '60 minutes' }
]

export function RuntimeSection() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const settings = useSettings()
  const update = useMutation({
    mutationFn: (idle_unload_minutes: number) => api.put<Settings>('/api/settings', { idle_unload_minutes }),
    onSuccess: (data) => qc.setQueryData(['settings'], data)
  })

  const current = settings.data?.idle_unload_minutes
  const choices =
    current === undefined || IDLE_CHOICES.some((c) => c.minutes === current)
      ? IDLE_CHOICES
      : [...IDLE_CHOICES, { minutes: current, label: `${current} minutes` }].sort((a, b) => a.minutes - b.minutes)

  return (
    <Tile className="px-[18px] py-4">
      <TileLabel
        icon={<Icon name="cpu" className="h-3.5 w-3.5" />}
        right={
          <Button size="sm" variant="ghost" onClick={() => navigate('/logs')}>
            <Icon name="terminal" className="h-3.5 w-3.5" />
            View logs
          </Button>
        }
      >
        Runtime
      </TileLabel>
      <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.02em]">Models</h2>
      <p className="mt-1 max-w-[520px] text-[12.5px] leading-relaxed text-mute">
        Loaded models hold GPU memory. Idle ones are unloaded automatically and reload on the next request; a reply that is
        still streaming is never interrupted.
      </p>
      <div className="mt-4">
        {settings.isPending ? (
          <Spinner />
        ) : (
          <div className="space-y-3">
            <label className="flex items-center gap-3 text-[13px]">
              <span className="w-[170px] shrink-0 text-mute">Unload idle models after</span>
              <select
                value={current ?? 30}
                disabled={update.isPending}
                onChange={(e) => update.mutate(Number(e.target.value))}
                className="h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] tracking-[0.02em] text-fg focus:border-signal focus:outline-none"
              >
                {choices.map((c) => (
                  <option key={c.minutes} value={c.minutes}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            {settings.isError && <ErrorText>{errorMessage(settings.error)}</ErrorText>}
            {update.isError && <ErrorText>{errorMessage(update.error)}</ErrorText>}
          </div>
        )}
      </div>
    </Tile>
  )
}
