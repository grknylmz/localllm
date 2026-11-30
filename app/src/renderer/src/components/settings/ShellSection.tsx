import { useEffect, useState } from 'react'
import type { ShellPrefs } from '../../../../preload/global'
import { useModels } from '../../lib/hooks'
import { Icon } from '../Icon'
import { Button, ErrorText, Kbd, ModelSelect, Spinner, Switch, Tile, TileLabel } from '../ui'

const CODE_KEYS: Record<string, string> = {
  Space: 'Space',
  Enter: 'Return',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`'
}

/** Electron accelerator for a key press, or null for a lone modifier / unsupported key / no modifier. */
export function acceleratorFor(e: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): string | null {
  let key: string | undefined
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3)
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5)
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code
  else key = CODE_KEYS[e.code]
  if (!key) return null
  const mods = [e.metaKey && 'Command', e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean)
  // Bare keys would swallow normal typing system-wide; function keys are the exception.
  if (mods.length === 0 && !/^F\d+$/.test(key)) return null
  return [...mods, key].join('+')
}

const GLYPHS: Record<string, string> = { Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧', Return: '↵', Space: 'Space' }

function prettyAccelerator(accel: string): string {
  return accel
    .split('+')
    .map((p) => GLYPHS[p] ?? p)
    .join(' ')
}

export function ShellSection() {
  const models = useModels()
  const [prefs, setPrefs] = useState<ShellPrefs | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)

  useEffect(() => {
    void window.localllm.getPrefs().then((r) => setPrefs(r.prefs))
  }, [])

  async function update(patch: Partial<ShellPrefs>) {
    const r = await window.localllm.setPrefs(patch)
    setPrefs(r.prefs)
    setError(r.error)
  }

  useEffect(() => {
    if (!recording) return
    function onKey(e: KeyboardEvent) {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(false)
        return
      }
      const accel = acceleratorFor(e)
      if (!accel) return
      setRecording(false)
      void update({ quickAskShortcut: accel })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording])

  const chatModels = (models.data ?? []).filter((m) => !m.is_embedding)

  return (
    <Tile className="px-[18px] py-4">
      <TileLabel icon={<Icon name="cmd" className="h-3.5 w-3.5" />}>Shell</TileLabel>
      <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.02em]">Menu bar & shortcut</h2>
      <p className="mt-1 max-w-[520px] text-[12.5px] leading-relaxed text-mute">
        A menu-bar icon for loaded models, and a global shortcut that opens Quick Ask from any app.
      </p>
      <div className="mt-4">
        {!prefs ? (
          <Spinner />
        ) : (
          <div className="space-y-4">
            <label className="flex items-center gap-3 text-[13px]">
              <Switch on={prefs.trayEnabled} onChange={(on) => void update({ trayEnabled: on })} />
              Show in menu bar
            </label>
            <div className="border-t border-dashed border-[#22251f]" />
            <div className="flex items-center gap-3 text-[13px]">
              <span className="w-[130px] shrink-0 text-mute">Quick Ask shortcut</span>
              <button
                type="button"
                onClick={() => setRecording((r) => !r)}
                title="Click, then press the new shortcut"
                className={`h-8 min-w-[150px] rounded-lg border px-3 font-mono text-[12px] transition-colors ${
                  recording ? 'animate-pulse border-signal text-signal' : 'border-line2 text-fg hover:border-[#4a4e46]'
                }`}
              >
                {recording ? 'Press keys…' : prefs.quickAskShortcut ? prettyAccelerator(prefs.quickAskShortcut) : 'Not set'}
              </button>
              <Button size="sm" variant="ghost" disabled={!prefs.quickAskShortcut} onClick={() => void update({ quickAskShortcut: null })}>
                Clear
              </Button>
            </div>
            <div className="flex items-center gap-3 text-[13px]">
              <span className="w-[130px] shrink-0 text-mute">Quick Ask model</span>
              <ModelSelect
                models={chatModels}
                value={prefs.quickAskModelId}
                onChange={(id) => void update({ quickAskModelId: id })}
                placeholder="Most recently used"
                className="min-w-0 flex-1"
              />
            </div>
            <p className="font-mono text-[10.5px] text-mute">
              In Quick Ask: <Kbd>↵</Kbd> ask · <Kbd>⌘↵</Kbd> open in LocalLLM · <Kbd>⌘N</Kbd> new · <Kbd>Esc</Kbd> hide
            </p>
            {error && <ErrorText>{error}</ErrorText>}
          </div>
        )}
      </div>
    </Tile>
  )
}
