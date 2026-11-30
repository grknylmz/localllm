import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, errorMessage } from '../../api'
import { basename, harnessName, useAgentFolders, useAgentView, useHarnesses, useInstallHarness, useLaunchAgent } from '../../lib/agents'
import { useDefaultModelId } from '../../lib/chats'
import { useModels } from '../../lib/hooks'
import { Icon } from '../Icon'
import { Button, ErrorText, inputClass, ModelSelect, Spinner, TileLabel } from '../ui'
import { FitNotice } from './FitNotice'

/** Prefill for a launch: "Relaunch with…" sets `replace` to the session it stops. */
export interface LaunchInitial {
  harness?: string
  model?: string
  cwd?: string
  replace?: string
}

/** Harness, model, folder and optional starting prompt for a new agent session. */
export function LaunchForm({ initial, onStarted }: { initial?: LaunchInitial; onStarted: (id: string) => void }) {
  const harnesses = useHarnesses()
  const models = useModels()
  const folders = useAgentFolders()
  const defaultModel = useDefaultModelId()
  const launch = useLaunchAgent()
  const install = useInstallHarness()
  const show = useAgentView((s) => s.show)
  const [harness, setHarness] = useState<string | null>(initial?.harness ?? null)
  const [model, setModel] = useState<string | null>(initial?.model ?? null)
  const [folder, setFolder] = useState<string | null>(initial?.cwd ?? null)
  const [prompt, setPrompt] = useState('')
  const [stopOld, setStopOld] = useState(true)

  const chatModels = (models.data ?? []).filter((m) => !m.is_embedding)
  const installed = (harnesses.data ?? []).filter((h) => h.installed)
  const harnessId = harness ?? installed[0]?.id ?? null
  const pins = (harnesses.data ?? []).find((h) => h.id === harnessId)?.pins_model ?? true
  const modelId = model ?? defaultModel
  const ready = !!harnessId && !!modelId && !!folder && !launch.isPending

  const started = (id: string) => {
    show(id)
    onStarted(id)
  }

  async function choose() {
    const [picked] = await window.localllm.pickFolder()
    if (picked) setFolder(picked)
  }

  function start() {
    if (!harnessId || !modelId || !folder) return
    launch.mutate(
      {
        harness: harnessId,
        model_id: modelId,
        cwd: folder,
        prompt: pins && prompt.trim() ? prompt : undefined,
        replace: initial?.replace && stopOld ? initial.replace : undefined
      },
      { onSuccess: (s) => started(s.id) }
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {harnesses.isPending && <Spinner />}
        {(harnesses.data ?? []).map((h) =>
          h.installed ? (
            <Button
              key={h.id}
              size="sm"
              className={h.id === harnessId ? '!border-signal !text-signal' : ''}
              aria-pressed={h.id === harnessId}
              onClick={() => setHarness(h.id)}
            >
              {h.name}
            </Button>
          ) : (
            <span key={h.id} className="flex items-center gap-1.5 rounded-lg border border-dashed border-line2 py-0.5 pl-2.5 pr-0.5 font-mono text-[11px] text-mute">
              {h.name} · Not installed
              <Button size="sm" variant="ghost" disabled={install.isPending} onClick={() => install.mutate(h.id, { onSuccess: (s) => started(s.id) })}>
                Install
              </Button>
            </span>
          )
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <ModelSelect models={chatModels} value={modelId} onChange={setModel} className="min-w-[220px]" />
          <Button size="sm" onClick={() => void choose()}>
            <Icon name="folder" className="h-3.5 w-3.5" />
            Choose folder…
          </Button>
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-mute" title={folder ?? undefined}>
            {folder ?? 'No folder chosen'}
          </span>
        </div>
        {modelId && <FitNotice modelIds={[modelId]} />}
      </div>
      <textarea
        rows={3}
        value={pins ? prompt : ''}
        disabled={!pins}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={pins ? 'Starting prompt (optional)' : 'opencode picks its model in /models; type your prompt there'}
        className={inputClass('resize-none font-mono text-[12px] disabled:opacity-50')}
      />
      <div className="flex items-center gap-3">
        {initial?.replace && (
          <label className="flex items-center gap-2 text-[12px] text-mute">
            <input type="checkbox" checked={stopOld} onChange={(e) => setStopOld(e.target.checked)} />
            Stop the current session
          </label>
        )}
        <Button variant="primary" className="ml-auto" disabled={!ready} onClick={start}>
          {launch.isPending ? 'Launching…' : 'Launch'}
        </Button>
      </div>
      {(launch.isError || install.isError) && <ErrorText>{errorMessage(launch.error ?? install.error)}</ErrorText>}
      {(folders.data?.length ?? 0) > 0 && (
        <div>
          <TileLabel>Recent folders</TileLabel>
          <div className="mt-1 max-h-[120px] overflow-y-auto">
            {folders.data!.map((f) => (
              <RecentFolder
                key={f.path}
                path={f.path}
                detail={`${harnessName(f.harness)} · ${chatModels.find((m) => m.id === f.model_id)?.display_name ?? 'model removed'}`}
                exists={f.exists}
                onPick={() => {
                  setFolder(f.path)
                  setHarness(f.harness)
                  if (f.model_id && chatModels.some((m) => m.id === f.model_id)) setModel(f.model_id)
                }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function RecentFolder({ path, detail, exists, onPick }: { path: string; detail: string; exists: boolean; onPick: () => void }) {
  const qc = useQueryClient()
  return (
    <div className={`flex items-center gap-2 border-t border-dashed border-[#22251f] py-1.5 first:border-t-0 ${exists ? '' : 'opacity-40'}`}>
      <button className="flex min-w-0 flex-1 items-baseline gap-2 text-left hover:text-live disabled:cursor-not-allowed disabled:hover:text-fg" disabled={!exists} onClick={onPick} title={path}>
        <span className="truncate text-[13px]">{basename(path)}</span>
        <span className="truncate font-mono text-[10.5px] text-mute">{detail}</span>
      </button>
      <button
        className="text-mute hover:text-fault"
        aria-label={`Forget ${path}`}
        onClick={() =>
          void api.del(`/api/agents/folders?path=${encodeURIComponent(path)}`).finally(() => qc.invalidateQueries({ queryKey: ['agent-folders'] }))
        }
      >
        <Icon name="x" className="h-3 w-3" />
      </button>
    </div>
  )
}
