import { useState } from 'react'
import { errorMessage } from '../../api'
import { basename, useAgentFolders, useAgentView, useCreateArena, useHarnesses } from '../../lib/agents'
import { useDefaultModelId } from '../../lib/chats'
import { useModels } from '../../lib/hooks'
import { Icon } from '../Icon'
import { Button, ErrorText, inputClass, ModelSelect, TileLabel } from '../ui'
import { FitNotice } from './FitNotice'

interface LaneDraft {
  harness: string
  model: string | null
}

/** One prompt, 2–4 harness × model lanes, each in its own git worktree. */
export function ArenaForm({ onDone }: { onDone: () => void }) {
  const harnesses = useHarnesses()
  const models = useModels()
  const folders = useAgentFolders()
  const defaultModel = useDefaultModelId()
  const create = useCreateArena()
  const showArena = useAgentView((s) => s.showArena)
  const [folder, setFolder] = useState<string | null>(null)
  const [prompt, setPrompt] = useState('')
  const [drafts, setDrafts] = useState<LaneDraft[] | null>(null)

  const chatModels = (models.data ?? []).filter((m) => !m.is_embedding)
  const pinnable = (harnesses.data ?? []).filter((h) => h.installed && h.pins_model)
  // Two lanes may run the same harness.
  const lanes: LaneDraft[] =
    drafts ??
    (pinnable.length
      ? [
          { harness: pinnable[0].id, model: defaultModel },
          { harness: (pinnable[1] ?? pinnable[0]).id, model: defaultModel }
        ]
      : [])
  const update = (i: number, patch: Partial<LaneDraft>) => setDrafts(lanes.map((l, j) => (j === i ? { ...l, ...patch } : l)))
  const chosenModels = lanes.flatMap((l) => (l.model ? [l.model] : []))
  const ready = !!folder && !!prompt.trim() && lanes.length >= 2 && lanes.every((l) => l.model) && !create.isPending

  if (!harnesses.isPending && pinnable.length === 0) {
    return <div className="text-[13px] text-mute">Arena needs omp or pi installed (two lanes may use the same harness).</div>
  }

  async function choose() {
    const [picked] = await window.localllm.pickFolder()
    if (picked) setFolder(picked)
  }

  function submit() {
    if (!ready || !folder) return
    create.mutate(
      { cwd: folder, prompt, lanes: lanes.map((l) => ({ harness: l.harness, model_id: l.model! })) },
      {
        onSuccess: (arena) => {
          showArena(arena.lanes.flatMap((l) => (l.session_id ? [l.session_id] : [])))
          onDone()
        }
      }
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void choose()}>
          <Icon name="folder" className="h-3.5 w-3.5" />
          Choose folder…
        </Button>
        {(folders.data?.length ?? 0) > 0 && (
          <select
            value=""
            onChange={(e) => e.target.value && setFolder(e.target.value)}
            className="h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] text-fg focus:border-signal focus:outline-none"
          >
            <option value="">Recent folders</option>
            {folders.data!.filter((f) => f.exists).map((f) => (
              <option key={f.path} value={f.path}>
                {basename(f.path)}
              </option>
            ))}
          </select>
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-mute" title={folder ?? undefined}>
          {folder ?? 'No folder chosen'}
        </span>
      </div>
      <textarea
        rows={4}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder="Prompt every lane starts with"
        className={inputClass('resize-none font-mono text-[12px]')}
      />
      <div>
        <TileLabel>Lanes</TileLabel>
        <div className="mt-1.5 flex flex-col gap-1.5">
          {lanes.map((l, i) => (
            <div key={i} className="flex items-center gap-2">
              <span className="w-4 font-mono text-[11px] text-mute">{i + 1}</span>
              <select
                value={l.harness}
                onChange={(e) => update(i, { harness: e.target.value })}
                className="h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] text-fg focus:border-signal focus:outline-none"
              >
                {pinnable.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </select>
              <ModelSelect models={chatModels} value={l.model} onChange={(m) => update(i, { model: m })} className="min-w-0 flex-1" />
              {lanes.length > 2 && (
                <button className="text-mute hover:text-fault" aria-label={`Remove lane ${i + 1}`} onClick={() => setDrafts(lanes.filter((_, j) => j !== i))}>
                  <Icon name="x" className="h-3 w-3" />
                </button>
              )}
            </div>
          ))}
        </div>
        {lanes.length < 4 && lanes.length > 0 && (
          <Button size="sm" variant="ghost" className="mt-1.5" onClick={() => setDrafts([...lanes, { ...lanes[lanes.length - 1] }])}>
            <Icon name="plus" className="h-3 w-3" />
            Add lane
          </Button>
        )}
      </div>
      <FitNotice modelIds={chosenModels} onUnify={() => setDrafts(lanes.map((l) => ({ ...l, model: lanes[0].model })))} />
      <p className="text-[12px] text-mute">Each lane runs in its own git worktree from HEAD; uncommitted changes in your folder are not included.</p>
      {create.isError && <ErrorText>{errorMessage(create.error)}</ErrorText>}
      <div className="flex justify-end">
        <Button variant="primary" disabled={!ready} onClick={submit}>
          {create.isPending ? 'Starting lanes…' : 'Start Arena'}
        </Button>
      </div>
    </div>
  )
}
