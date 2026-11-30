import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, errorMessage } from '../api'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { Badge, Button, ErrorText, Led, Modal, Spinner, Tile, TileLabel, inputClass } from '../components/ui'
import { formatCount } from '../lib/format'
import { useModels } from '../lib/hooks'
import { useCollections, useDocuments, useIndexing } from '../lib/knowledge'
import type { Collection, DocumentDetail, FromPathsResult, KnowledgeDocument, KnowledgeSearch, Model, SyncResult } from '../types'

/** Small embedding GGUFs that run well with llama.cpp, offered when none is installed. */
const SUGGESTED = [
  { label: 'nomic-embed-text v1.5', q: 'nomic-embed-text-v1.5-GGUF' },
  { label: 'Qwen3-Embedding 0.6B', q: 'Qwen3-Embedding-0.6B-GGUF' },
  { label: 'EmbeddingGemma 300M', q: 'embeddinggemma-300M-GGUF' }
]

const selectClass =
  'h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] tracking-[0.02em] text-fg focus:border-signal focus:outline-none'

function plural(n: number, word: string): string {
  return `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`
}

export default function KnowledgePage() {
  const collections = useCollections()
  const models = useModels()
  const embedders = (models.data ?? []).filter((m) => m.is_embedding)
  const [params, setParams] = useSearchParams()
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const list = collections.data ?? []
  const docParam = params.get('doc')
  const chunkParam = params.get('chunk')

  const current = list.find((c) => c.id === selected) ?? list[0] ?? null
  const totalChunks = list.reduce((n, c) => n + c.chunks, 0)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Knowledge" subtitle={`${plural(list.length, 'collection')} · ${plural(totalChunks, 'chunk')}`}>
        <Button variant="primary" onClick={() => setCreating(true)}>
          <Icon name="plus" className="h-3.5 w-3.5" strokeWidth={2} />
          New collection
        </Button>
      </PageHeader>
      {models.isSuccess && embedders.length === 0 && <EmbeddingCta />}
      <div className="flex min-h-0 flex-1 gap-3">
        <aside className="tile flex min-h-0 w-[260px] shrink-0 flex-col px-2.5 pb-2.5 pt-3.5">
          <TileLabel className="px-2 pb-2.5 pt-0.5">Collections · {list.length}</TileLabel>
          <div className="min-h-0 flex-1 space-y-px overflow-y-auto">
            {collections.isPending && (
              <div className="p-3">
                <Spinner />
              </div>
            )}
            {collections.isError && <div className="p-2 text-[12px] text-fault">{errorMessage(collections.error)}</div>}
            {collections.isSuccess && list.length === 0 && (
              <div className="p-3 font-mono text-[11px] leading-relaxed text-mute">
                No collections yet. Create one, then drop documents into it to chat with them.
              </div>
            )}
            {list.map((c) => (
              <CollectionRow
                key={c.id}
                collection={c}
                model={models.data?.find((m) => m.id === c.embed_model_id) ?? null}
                active={c.id === current?.id}
                onClick={() => setSelected(c.id)}
              />
            ))}
          </div>
        </aside>
        {current ? (
          <CollectionView key={current.id} collection={current} models={models.data ?? []} embedders={embedders} onDeleted={() => setSelected(null)} />
        ) : (
          <Tile className="min-w-0 flex-1 items-center justify-center gap-3 text-[13px] text-mute">
            <Icon name="book" className="h-6 w-6 text-dim" />
            <div>Collections hold your documents; attach them to a chat to answer from them with citations.</div>
          </Tile>
        )}
      </div>
      {creating && (
        <CreateModal
          embedders={embedders}
          onClose={() => setCreating(false)}
          onCreated={(c) => {
            setCreating(false)
            setSelected(c.id)
          }}
        />
      )}
      {docParam && (
        <DocumentModal
          id={docParam}
          chunk={chunkParam ? Number(chunkParam) : null}
          onClose={() => {
            params.delete('doc')
            params.delete('chunk')
            setParams(params, { replace: true })
          }}
          onCollection={setSelected}
        />
      )}
    </div>
  )
}

function EmbeddingCta() {
  return (
    <Tile className="shrink-0 px-[18px] py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5 text-[13px]">
          <Icon name="alert" className="h-4 w-4 text-warn" />
          <span>
            No embedding model installed. Collections work best with one: it finds passages by meaning, not just by keywords.
          </span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {SUGGESTED.map((s) => (
            <Link
              key={s.q}
              to={`/discover?source=hf&q=${encodeURIComponent(s.q)}`}
              className="inline-flex h-7 items-center rounded-lg border border-line2 px-2.5 font-mono text-[11px] text-fg transition-colors hover:border-signal hover:text-signal"
            >
              {s.label}
            </Link>
          ))}
          <Link to="/discover?source=hf&q=embedding" className="inline-flex h-7 items-center px-1.5 font-mono text-[11px] text-signal hover:underline">
            Browse embedding models →
          </Link>
        </div>
      </div>
    </Tile>
  )
}

function CollectionRow({ collection: c, model, active, onClick }: { collection: Collection; model: Model | null; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`block w-full rounded-[10px] px-2.5 py-2 text-left transition-colors ${
        active ? 'bg-tile2 text-white shadow-[inset_2px_0_0_#ff5b1a]' : 'text-[#aeb0a9] hover:bg-tile2/60'
      }`}
    >
      <div className="flex items-center gap-2">
        {c.folder && <Icon name="folder" className="h-3 w-3 shrink-0 text-mute" />}
        <span className="min-w-0 flex-1 truncate text-[13px]">{c.name}</span>
        {c.sync_error && <Led color="fault" />}
        {c.pending > 0 && <Led color="warn" pulse />}
      </div>
      <div className="mt-0.5 truncate font-mono text-[10.5px] text-mute">
        {plural(c.documents, 'doc')} · {plural(c.chunks, 'chunk')} · {c.embed_model_id ? (model?.display_name ?? 'model missing') : 'keyword only'}
      </div>
    </button>
  )
}

function EmbedderSelect({ embedders, value, onChange }: { embedders: Model[]; value: string | null; onChange: (id: string | null) => void }) {
  return (
    <select
      aria-label="Embedding model"
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className={`${selectClass} max-w-[260px]`}
    >
      {embedders.map((m) => (
        <option key={m.id} value={m.id}>
          {m.display_name}
        </option>
      ))}
      {value && !embedders.some((m) => m.id === value) && <option value={value}>Missing model</option>}
      <option value="">None · keyword search only</option>
    </select>
  )
}

function CreateModal({ embedders, onClose, onCreated }: { embedders: Model[]; onClose: () => void; onCreated: (c: Collection) => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [model, setModel] = useState<string | null>(embedders[0]?.id ?? null)
  const [folder, setFolder] = useState<string | null>(null)
  const create = useMutation({
    mutationFn: () => api.post<Collection>('/api/collections', { name: name.trim(), embed_model_id: model, folder }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ['collections'] })
      onCreated(c)
    }
  })
  async function linkFolder() {
    const [dir] = await window.localllm.pickFolder()
    if (!dir) return
    setFolder(dir)
    if (!name.trim()) setName(dir.split('/').filter(Boolean).pop() ?? '')
  }
  return (
    <Modal title="New collection" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) create.mutate()
        }}
      >
        <label className="block space-y-1.5">
          <span className="hud-label">Name</span>
          <input autoFocus className={inputClass('w-full')} value={name} onChange={(e) => setName(e.target.value)} placeholder="Project docs" />
        </label>
        <label className="block space-y-1.5">
          <span className="hud-label">Embedding model</span>
          <div>
            <EmbedderSelect embedders={embedders} value={model} onChange={setModel} />
          </div>
        </label>
        <div className="space-y-1.5">
          <span className="hud-label">Folder (optional)</span>
          {folder ? (
            <div className="flex items-center gap-2">
              <Icon name="folder" className="h-3.5 w-3.5 shrink-0 text-mute" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg" title={folder}>
                {folder}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setFolder(null)}>
                Remove
              </Button>
            </div>
          ) : (
            <div>
              <Button type="button" size="sm" onClick={() => void linkFolder()}>
                <Icon name="folder" className="h-3.5 w-3.5" />
                Link folder…
              </Button>
            </div>
          )}
          <div className="text-[12px] leading-relaxed text-mute">
            A linked folder stays in sync: new and changed files are indexed and deleted files removed (checked every 2 minutes, or with
            Sync now).
          </div>
        </div>
        {embedders.length === 0 && (
          <div className="text-[12px] leading-relaxed text-mute">
            Without an embedding model, search matches keywords only.{' '}
            <Link to="/discover?source=hf&q=embedding" className="text-signal hover:underline" onClick={onClose}>
              Download one
            </Link>{' '}
            (e.g. nomic-embed-text or Qwen3-Embedding-0.6B GGUF) and pick it later.
          </div>
        )}
        {create.isError && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim() || create.isPending}>
            Create
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function CollectionView({
  collection: c,
  models,
  embedders,
  onDeleted
}: {
  collection: Collection
  models: Model[]
  embedders: Model[]
  onDeleted: () => void
}) {
  const qc = useQueryClient()
  const docs = useDocuments(c.id)
  const [dragOver, setDragOver] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState(c.name)

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['collections'] })
    void qc.invalidateQueries({ queryKey: ['documents', c.id] })
  }

  const patch = useMutation({
    mutationFn: (body: { name?: string; embed_model_id?: string | null; folder?: string | null }) =>
      api.patch<Collection>(`/api/collections/${c.id}`, body),
    onMutate: () => setError(null),
    onError: (e) => setError(errorMessage(e)),
    onSettled: refresh
  })
  const remove = useMutation({
    mutationFn: () => api.del(`/api/collections/${c.id}`),
    onSuccess: () => {
      onDeleted()
      void qc.invalidateQueries({ queryKey: ['collections'] })
    },
    onError: (e) => setError(errorMessage(e))
  })
  const sync = useMutation({
    mutationFn: () => api.post<SyncResult>(`/api/collections/${c.id}/sync`),
    onMutate: () => setError(null),
    onSuccess: (r) =>
      setNotice(
        `Synced · ${r.added} added · ${r.updated} updated · ${r.removed} removed${r.skipped > 0 ? ` · ${r.skipped} unsupported skipped` : ''}`
      ),
    onError: (e) => setError(errorMessage(e)),
    onSettled: refresh
  })

  async function linkFolder() {
    const [dir] = await window.localllm.pickFolder()
    if (dir) patch.mutate({ folder: dir })
  }

  async function addPaths(paths: string[]) {
    if (paths.length === 0) return
    setError(null)
    setNotice('Scanning…')
    try {
      const r = await api.post<FromPathsResult>(`/api/collections/${c.id}/documents/from-path`, { paths })
      setNotice(`Added ${plural(r.documents.length, 'document')}${r.skipped ? ` · skipped ${r.skipped} unsupported` : ''}`)
    } catch (e) {
      setNotice(null)
      setError(errorMessage(e))
    }
    refresh()
  }

  async function uploadFiles(files: File[]) {
    let added = 0
    const failed: string[] = []
    for (const f of files) {
      const form = new FormData()
      form.append('file', f, f.name)
      try {
        await api.post<KnowledgeDocument[]>(`/api/collections/${c.id}/documents`, form)
        added++
      } catch (e) {
        failed.push(errorMessage(e))
      }
    }
    if (added) setNotice(`Added ${plural(added, 'document')}`)
    if (failed.length) setError(failed.join('\n'))
    refresh()
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragOver(false)
    const files = Array.from(e.dataTransfer.files)
    const withPath = files.map((f) => ({ f, path: window.localllm.pathForFile(f) }))
    void addPaths(withPath.filter((x) => x.path).map((x) => x.path))
    const rest = withPath.filter((x) => !x.path).map((x) => x.f)
    if (rest.length) void uploadFiles(rest)
  }

  const model = models.find((m) => m.id === c.embed_model_id) ?? null
  const list = docs.data ?? []

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      <Tile
        className={`min-h-0 flex-1 overflow-hidden ${dragOver ? 'outline outline-1 outline-signal' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragOver(false)
        }}
        onDrop={onDrop}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-line py-3.5 pl-5 pr-4">
          {renaming ? (
            <form
              className="min-w-0 flex-1"
              onSubmit={(e: FormEvent) => {
                e.preventDefault()
                if (nameDraft.trim() && nameDraft.trim() !== c.name) patch.mutate({ name: nameDraft.trim() })
                setRenaming(false)
              }}
            >
              <input
                autoFocus
                className={inputClass('w-full max-w-[320px] py-1')}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => setRenaming(false)}
                onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
              />
            </form>
          ) : (
            <h2 className="min-w-0 flex-1 truncate text-[17px] font-bold tracking-[-0.02em]" onDoubleClick={() => setRenaming(true)} title="Double-click to rename">
              {c.name}
            </h2>
          )}
          <EmbedderSelect
            embedders={embedders}
            value={c.embed_model_id}
            onChange={(id) => {
              if (c.documents === 0 || window.confirm('Changing the embedding model re-indexes every document in this collection. Continue?')) {
                patch.mutate({ embed_model_id: id })
              }
            }}
          />
          {c.dims != null && <Badge title="Embedding dimensions">{c.dims}D</Badge>}
          {!c.folder && (
            <Button
              title="Keep this collection in sync with a folder: new and changed files are indexed, removed files dropped"
              onClick={() => void linkFolder()}
            >
              <Icon name="folder" className="h-3.5 w-3.5" />
              Link folder…
            </Button>
          )}
          <Button title="Add files to this collection" onClick={() => void window.localllm.pickFiles().then(addPaths)}>
            <Icon name="file" className="h-3.5 w-3.5" />
            Add files…
          </Button>
          <Button title="Add every supported file in a folder (recursively)" onClick={() => void window.localllm.pickFolder().then(addPaths)}>
            <Icon name="folder" className="h-3.5 w-3.5" />
            Add folder…
          </Button>
          <Button variant="ghost" className="w-8 !px-0" title="Rename collection" onClick={() => setRenaming(true)}>
            <Icon name="edit" className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            className="w-8 !px-0 hover:!text-fault"
            title="Delete collection"
            onClick={() => window.confirm(`Delete the collection “${c.name}” and its index? Your files are not touched.`) && remove.mutate()}
          >
            <Icon name="trash" className="h-4 w-4" />
          </Button>
        </header>
        {c.folder && (
          <div data-collection-folder className="flex items-center gap-2.5 border-b border-line px-5 py-2 text-[12px]">
            <Icon name="folder" className="h-3.5 w-3.5 shrink-0 text-mute" />
            <span className="min-w-0 truncate font-mono text-[11.5px] text-fg" title={c.folder}>
              {c.folder}
            </span>
            {c.sync_error ? (
              <span className="min-w-0 flex-1 truncate text-fault" title={c.sync_error}>
                {c.sync_error}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-mute">
                {c.synced_at ? `synced ${new Date(c.synced_at).toLocaleTimeString()}` : 'not synced yet'}
              </span>
            )}
            <Button size="sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
              <Icon name="refresh" className="h-3.5 w-3.5" />
              Sync now
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                window.confirm('Stop syncing this collection with its folder? Documents already indexed stay.') && patch.mutate({ folder: null })
              }
            >
              Unlink
            </Button>
          </div>
        )}
        {(error || notice) && (
          <div className="space-y-2 border-b border-line px-5 py-2.5">
            {error && <ErrorText>{error}</ErrorText>}
            {notice && !error && <div className="font-mono text-[11px] text-mute">{notice}</div>}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {docs.isPending && (
            <div className="p-5">
              <Spinner />
            </div>
          )}
          {docs.isError && (
            <div className="p-5">
              <ErrorText>{errorMessage(docs.error)}</ErrorText>
            </div>
          )}
          {docs.isSuccess && list.length === 0 && (
            <div className="flex flex-col items-center gap-3 py-16 text-center text-[13px] text-mute">
              <Icon name="file" className="h-6 w-6 text-dim" />
              <div>
                Drop files or folders here, or use <span className="text-fg">Add files…</span>
              </div>
              <div className="font-mono text-[11px]">PDF · Word · PowerPoint · Excel · Markdown · text · CSV · code</div>
            </div>
          )}
          {list.length > 0 && (
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-[1] bg-tile">
                <tr className="text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="border-b border-line2 py-[11px] pl-5 pr-3 font-normal">Document</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Status</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Chunks</th>
                  <th className="border-b border-line2 px-3 py-[11px] font-normal">Chars</th>
                  <th className="border-b border-line2 px-3 py-[11px]" />
                </tr>
              </thead>
              <tbody>
                {list.map((d) => (
                  <DocumentRow key={d.id} doc={d} onChanged={refresh} onError={setError} />
                ))}
              </tbody>
            </table>
          )}
        </div>
        <footer className="flex h-9 shrink-0 items-center gap-2 border-t border-line px-4 font-mono text-[10.5px] tracking-[0.04em] text-mute">
          <Icon name="book" className="h-3.5 w-3.5" />
          {plural(c.documents, 'document')} · {plural(c.chunks, 'chunk')} ·{' '}
          {c.embed_model_id ? `hybrid search · ${model?.display_name ?? 'embedding model missing'}` : 'keyword search only'}
        </footer>
      </Tile>
      <SearchTile collection={c} />
    </div>
  )
}

const STATUS: Record<KnowledgeDocument['status'], { led: 'off' | 'warn' | 'live' | 'fault'; text: string }> = {
  queued: { led: 'off', text: 'text-mute' },
  indexing: { led: 'warn', text: 'text-warn' },
  ready: { led: 'live', text: 'text-live' },
  failed: { led: 'fault', text: 'text-fault' }
}

const TD = 'border-b border-line px-3 py-[11px] align-middle'

function DocumentRow({ doc, onChanged, onError }: { doc: KnowledgeDocument; onChanged: () => void; onError: (e: string | null) => void }) {
  const progress = useIndexing((s) => s[doc.id])
  const [, setParams] = useSearchParams()
  const run = useMutation({
    mutationFn: (op: 'reindex' | 'delete') => (op === 'reindex' ? api.post(`/api/documents/${doc.id}/reindex`) : api.del(`/api/documents/${doc.id}`)),
    onMutate: () => onError(null),
    onError: (e) => onError(errorMessage(e)),
    onSettled: onChanged
  })
  const st = STATUS[doc.status]
  const pct = progress && progress.total > 0 ? Math.round((progress.chunks / progress.total) * 100) : null
  return (
    <>
      <tr data-document={doc.name} className="font-mono text-[12px] text-[#b7b9b2] transition-colors hover:bg-tile2/60">
        <td className={`${TD} max-w-0 pl-5`}>
          <button
            className="block max-w-full truncate text-left font-sans text-[13.5px] text-fg hover:underline disabled:no-underline"
            disabled={doc.status !== 'ready'}
            onClick={() => setParams({ doc: doc.id })}
            title={doc.status === 'ready' ? 'View chunks' : undefined}
          >
            {doc.name}
          </button>
          <div className="mt-0.5 truncate text-[10.5px] text-mute" title={doc.source_path ?? undefined}>
            {doc.source_path ?? 'uploaded copy'}
          </div>
        </td>
        <td className={`${TD} w-[170px]`}>
          <span className={`inline-flex items-center gap-1.5 text-[11px] tracking-[0.06em] ${st.text}`}>
            <Led color={st.led} pulse={doc.status === 'indexing'} />
            {doc.status === 'indexing' && pct !== null ? `Embedding ${pct}%` : doc.status[0].toUpperCase() + doc.status.slice(1)}
          </span>
          {doc.status === 'indexing' && pct !== null && (
            <div className="mt-1.5 h-[3px] w-full max-w-[140px] bg-dim">
              <div className="h-full bg-warn transition-[width]" style={{ width: `${pct}%` }} />
            </div>
          )}
        </td>
        <td className={`${TD} tabular-nums`}>{doc.status === 'ready' ? formatCount(doc.chunks) : '—'}</td>
        <td className={`${TD} tabular-nums`}>{doc.chars ? formatCount(doc.chars) : '—'}</td>
        <td className={TD}>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" disabled={run.isPending || doc.status === 'queued'} onClick={() => run.mutate('reindex')}>
              Reindex
            </Button>
            <Button size="sm" className="hover:!border-fault/50 hover:!bg-fault/10 hover:!text-fault" disabled={run.isPending} onClick={() => run.mutate('delete')}>
              Delete
            </Button>
          </div>
        </td>
      </tr>
      {doc.status === 'failed' && doc.error && (
        <tr>
          <td colSpan={5} className="border-b border-line px-5 pb-2.5 pt-0">
            <div className="truncate font-mono text-[11px] text-fault" title={doc.error}>
              {doc.error}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function SearchTile({ collection: c }: { collection: Collection }) {
  const [q, setQ] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [, setParams] = useSearchParams()
  const search = useQuery({
    queryKey: ['knowledge-search', c.id, submitted],
    queryFn: () =>
      api.get<KnowledgeSearch>(`/api/collections/search?ids=${encodeURIComponent(c.id)}&k=8&q=${encodeURIComponent(submitted)}`),
    enabled: !!submitted
  })
  const hits = search.data?.hits ?? []
  return (
    <Tile className="max-h-[40%] shrink-0 overflow-hidden">
      <form
        className="flex shrink-0 items-center gap-2 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault()
          setSubmitted(q.trim())
        }}
      >
        <Icon name="search" className="h-4 w-4 text-mute" />
        <input
          className={inputClass('min-w-0 flex-1 py-1')}
          placeholder={`Test search in ${c.name}…`}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <Button type="submit" disabled={!q.trim() || search.isFetching}>
          {search.isFetching ? <Spinner className="!h-3 !w-3" /> : 'Search'}
        </Button>
      </form>
      {submitted && (
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line px-4 pb-3">
          {search.isError && (
            <div className="pt-3">
              <ErrorText>{errorMessage(search.error)}</ErrorText>
            </div>
          )}
          {search.data?.notices.map((n) => (
            <div key={n} className="flex items-center gap-2 pt-2.5 font-mono text-[11px] text-warn">
              <Icon name="alert" className="h-3.5 w-3.5" />
              {n}
            </div>
          ))}
          {search.isSuccess && hits.length === 0 && <div className="pt-3 font-mono text-[11px] text-mute">No matches.</div>}
          {hits.map((h, i) => (
            <button
              key={h.chunk_id}
              data-hit={i + 1}
              className="block w-full border-b border-dashed border-line2 py-2.5 text-left last:border-b-0 hover:bg-tile2/40"
              onClick={() => setParams({ doc: h.document_id, chunk: String(h.idx) })}
            >
              <div className="flex items-baseline gap-2.5 font-mono text-[10.5px]">
                <span className="w-6 shrink-0 tabular-nums text-signal">[{i + 1}]</span>
                <span className="min-w-0 truncate text-[12.5px] text-fg">{h.document_name}</span>
                <span className="shrink-0 text-mute">chunk {h.idx + 1}</span>
                <span className="ml-auto shrink-0 tabular-nums text-mute" title="Cosine similarity · fused rank score">
                  {h.similarity != null ? `cos ${h.similarity.toFixed(2)} · ` : 'keyword · '}
                  {(h.score * 100).toFixed(1)}
                </span>
              </div>
              <div className="mt-1 line-clamp-3 pl-[34px] text-[12px] leading-snug text-[#a9aba4]">{h.text}</div>
            </button>
          ))}
        </div>
      )}
    </Tile>
  )
}

/** Chunks of a document, opened from a citation (`doc://…`) or a search hit; scrolls to `chunk`. */
function DocumentModal({ id, chunk, onClose, onCollection }: { id: string; chunk: number | null; onClose: () => void; onCollection: (id: string) => void }) {
  const detail = useQuery({ queryKey: ['document', id], queryFn: () => api.get<DocumentDetail>(`/api/documents/${id}`) })
  const target = useRef<HTMLDivElement>(null)
  const collectionId = detail.data?.document.collection_id
  useEffect(() => {
    if (collectionId) onCollection(collectionId)
  }, [collectionId])
  useEffect(() => {
    target.current?.scrollIntoView({ block: 'center' })
  }, [detail.data, chunk])
  return (
    <Modal title={detail.data?.document.name ?? 'Document'} onClose={onClose} width="max-w-3xl">
      {detail.isPending && <Spinner />}
      {detail.isError && <ErrorText>{errorMessage(detail.error)}</ErrorText>}
      {detail.data && (
        <div className="max-h-[65vh] space-y-2 overflow-y-auto pr-1">
          {detail.data.document.source_path && (
            <div className="truncate font-mono text-[10.5px] text-mute">{detail.data.document.source_path}</div>
          )}
          {detail.data.chunks.length === 0 && <div className="font-mono text-[11px] text-mute">This document has no indexed chunks.</div>}
          {detail.data.chunks.map((c) => (
            <div
              key={c.idx}
              ref={c.idx === chunk ? target : undefined}
              className={`rounded-lg border px-3 py-2 ${c.idx === chunk ? 'border-signal/60 bg-signal/5' : 'border-line2'}`}
            >
              <div className="hud-label mb-1">Chunk {c.idx + 1}</div>
              <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[#c9cbc4]">{c.text}</div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
