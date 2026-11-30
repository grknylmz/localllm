import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, errorMessage } from '../../api'
import type { MlxEngine, MlxEngineStatus, MlxStatus } from '../../types'
import { Icon } from '../Icon'
import { Badge, Button, ErrorText, Spinner, Tile, TileLabel, inputClass } from '../ui'

/** The MLX engines (mlx_lm.server, mlx_vlm.server); refreshed by `mlx.install` events. */
export function useMlxStatus() {
  return useQuery({ queryKey: ['mlx'], queryFn: () => api.get<MlxStatus>('/api/mlx'), staleTime: 30_000 })
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4 border-t border-dashed border-[#22251f] py-2.5 font-mono text-[11.5px] first:border-t-0">
      <span className="shrink-0 tracking-[0.1em] text-mute">{k}</span>
      <span className="ml-auto min-w-0 truncate text-right tabular-nums text-fg">{children}</span>
    </div>
  )
}

/** Status, version and path rows of one engine. */
function EngineRows({ e, module }: { e: MlxEngineStatus; module: string }) {
  return (
    <>
      <Row k="STATUS">
        {e.available ? (
          <span className="text-live">Ready</span>
        ) : e.error ? (
          <span className="text-fault">Not working</span>
        ) : (
          <span className="text-mute">Not installed</span>
        )}
      </Row>
      <Row k="VERSION">{e.version ? `${module} ${e.version}` : '—'}</Row>
      <Row k="PATH">
        <span title={e.path ?? undefined}>
          {e.path ?? '—'}
          {e.custom_path && <span className="text-mute"> · custom</span>}
        </span>
      </Row>
    </>
  )
}

export function MlxSection() {
  const qc = useQueryClient()
  const status = useMlxStatus()
  const [params] = useSearchParams()
  const focus = params.get('focus') === 'mlx'
  const tileRef = useRef<HTMLDivElement>(null)
  const logRef = useRef<HTMLPreElement>(null)
  const [editing, setEditing] = useState(false)
  const [path, setPath] = useState('')
  const [error, setError] = useState<string | null>(null)
  const s = status.data

  useEffect(() => {
    if (focus) tileRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focus])

  const logLength = s?.install_log.length ?? 0
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logLength])

  const install = useMutation({
    mutationFn: (engine: MlxEngine) => api.post(engine === 'mlx_vlm' ? '/api/mlx/install?engine=vision' : '/api/mlx/install'),
    onMutate: () => setError(null),
    onSuccess: (_data, engine) =>
      qc.setQueryData<MlxStatus>(['mlx'], (old) => old && { ...old, installing: true, install_engine: engine, install_log: [] }),
    onError: (err) => setError(errorMessage(err))
  })

  const savePath = useMutation({
    mutationFn: (p: string | null) => api.put<MlxStatus>('/api/mlx', { path: p }),
    onMutate: () => setError(null),
    onSuccess: (data) => {
      qc.setQueryData(['mlx'], data)
      void qc.invalidateQueries({ queryKey: ['catalog-detail'] })
      setEditing(false)
    },
    onError: (err) => setError(errorMessage(err))
  })

  const badge = !s ? null : !s.supported ? (
    <Badge>Unsupported</Badge>
  ) : s.installing ? (
    <Badge color="amber">Installing…</Badge>
  ) : s.available ? (
    <Badge color="live">Installed</Badge>
  ) : s.error ? (
    <Badge color="red">Not working</Badge>
  ) : (
    <Badge>Not installed</Badge>
  )

  return (
    <div ref={tileRef}>
      <Tile className={`px-[18px] py-4 ${focus ? 'shadow-[inset_0_0_0_1px_rgba(255,91,26,0.35)]' : ''}`}>
        <TileLabel icon={<Icon name="bolt" className="h-3.5 w-3.5" />} right={badge}>
          Engine
        </TileLabel>
        <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.02em]">MLX engine</h2>
        <p className="mt-1 max-w-[520px] text-[12.5px] leading-relaxed text-mute">
          Runs MLX models (Apple's array framework, often faster than GGUF on M-series chips) with mlx_lm.server. It is a
          separate Python tool: Install sets it up with uv (<span className="font-mono">uv tool install mlx-lm</span>), or
          with pip when uv is missing. Vision-language MLX models need the vision engine below.
        </p>
        <div className="mt-4">
          {status.isPending && <Spinner />}
          {status.isError && <ErrorText>{errorMessage(status.error)}</ErrorText>}
          {s && !s.supported && <div className="text-[13px] text-mute">{s.error ?? 'MLX needs a Mac with Apple Silicon.'}</div>}
          {s?.supported && (
            <div className="space-y-3">
              <div>
                <EngineRows e={s} module="mlx_lm" />
                <Row k="INSTALLER">{s.uv_available ? 'uv' : 'pip (python3)'}</Row>
              </div>
              {s.error && <ErrorText>{s.error}</ErrorText>}

              {editing ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    savePath.mutate(path.trim() || null)
                  }}
                >
                  <input
                    className={inputClass('h-8 min-w-0 flex-1 font-mono text-[12px]')}
                    placeholder="/path/to/mlx_lm.server (empty = auto-detect)"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                    autoFocus
                  />
                  <Button type="submit" size="sm" variant="primary" disabled={savePath.isPending}>
                    {savePath.isPending ? <Spinner className="h-3 w-3" /> : 'Save'}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={s.available ? 'secondary' : 'primary'}
                    disabled={s.installing || install.isPending}
                    onClick={() => install.mutate('mlx_lm')}
                  >
                    {s.installing && s.install_engine === 'mlx_lm' ? <Spinner className="h-3 w-3" /> : <Icon name="download" className="h-3.5 w-3.5" />}
                    {s.installing && s.install_engine === 'mlx_lm' ? 'Installing…' : s.available ? 'Update MLX engine' : 'Install MLX engine'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setPath(s.custom_path ? (s.path ?? '') : '')
                      setEditing(true)
                    }}
                  >
                    <Icon name="edit" className="h-3.5 w-3.5" />
                    Set path
                  </Button>
                  {s.custom_path && (
                    <Button size="sm" variant="ghost" disabled={savePath.isPending} onClick={() => savePath.mutate(null)}>
                      Auto-detect
                    </Button>
                  )}
                </div>
              )}
              <div data-mlx-vision className="space-y-2.5 border-t border-line pt-3">
                <div className="flex items-center gap-2">
                  <Icon name="eye" className="h-3.5 w-3.5 text-mute" />
                  <span className="text-[13.5px] font-semibold">Vision engine</span>
                  <span className="font-mono text-[11px] text-mute">mlx-vlm</span>
                </div>
                <p className="max-w-[520px] text-[12.5px] leading-relaxed text-mute">
                  Runs vision-language MLX models (Gemma 3, Qwen-VL, Inkling and more) with image input through
                  mlx_vlm.server. Install sets it up the same way (<span className="font-mono">uv tool install mlx-vlm</span>).
                </p>
                <div>
                  <EngineRows e={s.vision} module="mlx_vlm" />
                </div>
                {s.vision.error && <ErrorText>{s.vision.error}</ErrorText>}
                <Button
                  size="sm"
                  variant={s.vision.available ? 'secondary' : 'primary'}
                  disabled={s.installing || install.isPending}
                  onClick={() => install.mutate('mlx_vlm')}
                >
                  {s.installing && s.install_engine === 'mlx_vlm' ? <Spinner className="h-3 w-3" /> : <Icon name="download" className="h-3.5 w-3.5" />}
                  {s.installing && s.install_engine === 'mlx_vlm'
                    ? 'Installing…'
                    : s.vision.available
                      ? 'Update vision engine'
                      : 'Install vision engine'}
                </Button>
              </div>
              <ErrorText>{error}</ErrorText>

              {s.install_log.length > 0 && (
                <pre
                  ref={logRef}
                  className="max-h-[180px] overflow-auto whitespace-pre-wrap break-all rounded-[10px] border border-line bg-[#0b0c0b] px-3 py-2 font-mono text-[10.5px] leading-relaxed text-[#a9aba4]"
                >
                  {s.install_log.join('\n')}
                </pre>
              )}
            </div>
          )}
        </div>
      </Tile>
    </div>
  )
}
