import { useQuery } from '@tanstack/react-query'
import { useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { api } from '../../api'
import { useDismiss, usePlacement } from '../../lib/hooks'
import type { Params, Settings, ToolApprovalMode } from '../../types'
import { CHIP, chipTone } from '../Composer'
import { Icon } from '../Icon'
import { Slider, Switch, Tile, TileLabel } from '../ui'

const MODES: { mode: ToolApprovalMode; label: string; hint: string }[] = [
  { mode: 'never', label: 'Approve for me', hint: 'Run every tool call without asking.' },
  {
    mode: 'ask',
    label: 'Ask for risky tools',
    hint: 'Ask before the browser, MCP tools, workspace edits and commands. Web search and reads run freely.'
  },
  { mode: 'always', label: 'Ask every time', hint: 'Ask before every tool call, including web search.' }
]

const modeLabel = (m: ToolApprovalMode) => MODES.find((x) => x.mode === m)?.label ?? m

const isMode = (v: unknown): v is ToolApprovalMode => v === 'ask' || v === 'always' || v === 'never'

/** The chat's approval mode: its own `tool_approval` param, else the app setting. */
export function useApprovalMode(params: Params): { mode: ToolApprovalMode; own: boolean; appDefault: ToolApprovalMode } {
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/api/settings') })
  const appDefault = settings.data?.tool_approval ?? 'ask'
  const own = params.tool_approval
  return isMode(own) ? { mode: own, own: true, appDefault } : { mode: appDefault, own: false, appDefault }
}

/**
 * Tool permission dropdown for one chat. `chip` sits in the composer toolbar and opens upward;
 * `field` is the full-width settings control and opens downward. Picking "App default" clears
 * the chat's own mode.
 */
export function PermissionMenu({
  params,
  onChange,
  variant = 'chip'
}: {
  params: Params
  onChange: (mode: ToolApprovalMode | null) => void
  variant?: 'chip' | 'field'
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const { mode, own, appDefault } = useApprovalMode(params)
  useDismiss(ref, open, () => setOpen(false))
  const placement = usePlacement(ref, open)

  function pick(m: ToolApprovalMode | null) {
    onChange(m)
    setOpen(false)
  }

  const chip = variant === 'chip'
  return (
    <div ref={ref} className={`relative ${chip ? 'shrink-0' : 'w-full'}`}>
      <button
        type="button"
        data-permission-menu
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`Tool permissions: ${MODES.find((m) => m.mode === mode)?.hint}`}
        onClick={() => setOpen((o) => !o)}
        className={
          chip
            ? `${CHIP} ${chipTone(false, open)}`
            : 'flex h-11 w-full items-center gap-2.5 rounded-full bg-white/[0.05] px-4 text-[13.5px] text-fg transition-colors hover:bg-white/[0.08]'
        }
      >
        <Icon name="shield" className={chip ? 'h-[15px] w-[15px]' : 'h-[17px] w-[17px]'} />
        <span className={chip ? '' : 'flex-1 text-left'}>{modeLabel(mode)}</span>
        <Icon name="chevd" className={`h-3.5 w-3.5 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Tool permissions"
          style={{ maxHeight: placement.maxHeight }}
          className={`absolute z-40 w-[300px] overflow-y-auto rounded-2xl border border-white/[0.08] bg-[#151714] p-1.5 shadow-[0_24px_60px_-10px_rgba(0,0,0,0.7)] ${
            chip ? 'left-0' : 'right-0'
          } ${placement.below ? 'top-full mt-2' : 'bottom-full mb-2'}`}
        >
          {MODES.map((m) => (
            <button
              key={m.mode}
              type="button"
              role="option"
              aria-selected={mode === m.mode}
              onClick={() => pick(m.mode)}
              className="flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-white/[0.05]"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[13.5px] text-fg">{m.label}</span>
                <span className="mt-0.5 block text-[12px] leading-snug text-mute">{m.hint}</span>
              </span>
              {mode === m.mode && <Icon name="check" className="mt-0.5 h-4 w-4 shrink-0 text-live" strokeWidth={2} />}
            </button>
          ))}
          <div className="mx-2 my-1 border-t border-white/[0.06]" />
          <button
            type="button"
            role="option"
            aria-selected={!own}
            onClick={() => pick(null)}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[12.5px] text-mute transition-colors hover:bg-white/[0.05] hover:text-fg"
          >
            <span className="flex-1">Use app default · {modeLabel(appDefault)}</span>
            {!own && <Icon name="check" className="h-4 w-4 shrink-0 text-live" strokeWidth={2} />}
          </button>
        </div>
      )}
    </div>
  )
}

function SwitchRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center gap-3 py-2" title={hint}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-fg">{label}</div>
        <div className="mt-0.5 text-[11.5px] leading-snug text-mute">{hint}</div>
      </div>
      <Switch label={label} on={checked} onChange={onChange} />
    </div>
  )
}

/** Per-call duration caps offered by the slider; 0 keeps each tool's own limit. */
const DURATIONS = [0, 30, 60, 120, 300, 600, 900, 1800]

function durationLabel(secs: number): string {
  if (secs === 0) return 'Tool default'
  if (secs < 60) return `${secs} seconds`
  const m = secs / 60
  return `${m} minute${m === 1 ? '' : 's'}`
}

/** Drops `key` from params (the daemon then uses its default). */
function without(p: Params, key: string): Params {
  const next = { ...p }
  delete next[key]
  return next
}

/**
 * Side-panel "Tools" tile: how the harness treats tool calls in this chat (healing, nudges,
 * de-duplication), who approves them, and per-message / per-call limits. Toggles and sliders go
 * through the debounced params PATCH; the permission mode saves at once.
 */
export function ToolSettingsTile({
  params,
  setParams,
  onApproval
}: {
  params: Params
  setParams: Dispatch<SetStateAction<Params>>
  onApproval: (mode: ToolApprovalMode | null) => void
}) {
  const { mode } = useApprovalMode(params)
  const flag = (key: string) => params[key] !== false
  const setFlag = (key: string) => (v: boolean) => setParams((p) => ({ ...p, [key]: v }))
  const maxCalls = typeof params.max_tool_calls === 'number' ? params.max_tool_calls : 0
  const timeout = typeof params.tool_timeout_secs === 'number' ? params.tool_timeout_secs : 0
  const closest = DURATIONS.findIndex((d) => d >= timeout)
  const timeoutIdx = closest < 0 ? DURATIONS.length - 1 : closest

  return (
    <Tile className="shrink-0 px-[18px] py-3.5" data-tool-settings>
      <TileLabel className="mb-1">Tools</TileLabel>
      <SwitchRow
        label="Auto-heal tool calls"
        hint="Repair malformed arguments and near-miss tool names, and run calls written as text."
        checked={flag('tool_heal')}
        onChange={setFlag('tool_heal')}
      />
      <SwitchRow
        label="Nudge tool calls"
        hint="Prompt the model again when it stalls or announces a call without making it."
        checked={flag('tool_nudge')}
        onChange={setFlag('tool_nudge')}
      />
      <SwitchRow
        label="Deduplicate tool calls"
        hint="Reuse the result when the same search or file read repeats within a reply."
        checked={flag('tool_dedupe')}
        onChange={setFlag('tool_dedupe')}
      />
      <SwitchRow
        label="Confirm tool calls"
        hint="Ask before every tool call runs."
        checked={mode === 'always'}
        onChange={(v) => onApproval(v ? 'always' : 'ask')}
      />
      <div className="py-2">
        <div className="mb-2 text-[13px] text-fg">Tool permissions</div>
        <PermissionMenu variant="field" params={params} onChange={onApproval} />
      </div>
      <div className="space-y-3 pt-2">
        <Slider
          label="Max tool calls / message"
          min={0}
          max={100}
          step={1}
          value={maxCalls}
          format={(v) => (v === 0 ? 'Auto' : String(v))}
          onChange={(v) => setParams((p) => (v === 0 ? without(p, 'max_tool_calls') : { ...p, max_tool_calls: v }))}
        />
        <Slider
          label="Max tool call duration"
          min={0}
          max={DURATIONS.length - 1}
          step={1}
          value={timeoutIdx}
          format={(i) => durationLabel(DURATIONS[i])}
          onChange={(i) => setParams((p) => (i === 0 ? without(p, 'tool_timeout_secs') : { ...p, tool_timeout_secs: DURATIONS[i] }))}
        />
      </div>
    </Tile>
  )
}
