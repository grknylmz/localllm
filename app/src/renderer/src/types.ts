// Types mirroring the daemon HTTP contract.

export type Source = 'hf' | 'ollama' | 'modelscope'

export interface SystemInfo {
  chip: string
  total_ram_bytes: number
  /** Memory the GPU may use for models: Metal's working-set limit. */
  gpu_budget_bytes: number
  /** `metal` = probed from llama.cpp, `sysctl` = iogpu.wired_limit_mb, `estimate` = 70% of RAM fallback. */
  gpu_budget_source: 'metal' | 'sysctl' | 'estimate'
  /** Current `iogpu.wired_limit_mb`; 0 = macOS default. */
  gpu_wired_limit_mb: number
  /** Limit applied from LocalLLM (macOS forgets it at restart). */
  gpu_saved_limit_mb: number | null
  /** Highest limit LocalLLM will set (RAM minus 4 GB). */
  gpu_max_limit_mb: number
  free_disk_bytes: number
  /** Seconds since the daemon started. */
  uptime_secs: number
  /** Unified memory bandwidth from the chip's specs (GB/s); null off known Apple Silicon. */
  memory_bandwidth_gbps: number | null
}

export type Fit = 'fits' | 'tight' | 'toolarge'

/** A result ordering a provider supports (`GET /api/catalog/sorts`); the first per source is the default. */
export interface CatalogSort {
  id: string
  label: string
}

export type CatalogSorts = Record<Source, CatalogSort[]>

export interface CatalogItem {
  source: string
  id: string
  name: string
  author: string
  downloads: number
  likes: number | null
  updated: string | null
  tags: string[]
  gated: boolean
  /** Weight format the result is offered in. */
  format: ModelFormat
  /** Total parameter count. */
  params: number | null
  /** MoE parameters read per token (from the base model's config, else the name). */
  active_params: number | null
  /** Lookup-table parameters kept in host memory (Engram n-grams, per-layer embeddings); part of `params`. */
  aux_params: number
  /** Pipeline tag / ModelScope task; null for Ollama. */
  task: string | null
  /** Repo this one quantizes (benchmark lookup). */
  base_model: string | null
  /** Estimated decode tokens/s on this Mac. */
  est_tps: number | null
}

/** One page of `GET /api/catalog/search`; `next_page` is null when the source is exhausted. */
export interface SearchPage {
  items: CatalogItem[]
  next_page: number | null
}

export interface CatalogTask {
  id: string
  label: string
}

export interface Benchmark {
  id: string
  label: string
  /** Badge text. */
  short: string
  group: string
}

/** `GET /api/catalog/filters`. */
export interface CatalogFilters {
  tasks: Record<Source, Partial<Record<ModelFormat, CatalogTask[]>>>
  runtimes: Record<Source, ModelFormat[]>
  benchmarks: Benchmark[]
  /** Largest GPU-resident parameter count whose ~3.8-bit weights fit the GPU budget. */
  fits_max_params: number | null
  memory_bandwidth_gbps: number | null
}

/** A row of `GET /api/catalog/leaderboard`. */
export interface LeaderboardEntry {
  rank: number
  model_id: string
  name: string
  author: string
  value: number
  verified: boolean
  params: number | null
  active_params: number | null
  est_tps: number | null
  fit: Fit | null
}

export interface RemoteFile {
  path: string
  url: string
  size: number
  sha256: string | null
}

export interface Variant {
  key: string
  quant: string | null
  files: RemoteFile[]
  size_bytes: number
  /** GPU memory needed at a modest context: weights on the GPU plus KV/compute headroom. */
  required_bytes: number
  mmproj: RemoteFile | null
  fit: Fit
  /** Estimated decode tokens/s on this Mac. */
  est_tps: number | null
}

export interface CatalogDetail {
  item: CatalogItem
  description: string | null
  license: string | null
  ctx_max: number | null
  arch: string | null
  has_vision: boolean
  variants: Variant[]
  recommended: string | null
  /** `mlx` repos have one variant holding every file the MLX engine needs. */
  format: ModelFormat
  /** MLX server that would run it; null for GGUF. */
  engine: MlxEngine | null
  /** Why this model cannot be downloaded and run (e.g. an architecture no MLX engine can load). */
  unsupported: string | null
}

export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface Download {
  id: string
  source: string
  repo: string
  variant: string
  status: DownloadStatus
  total_bytes: number
  done_bytes: number
  error: string | null
  created_at: string
}

export type RuntimeState = 'loading' | 'ready' | 'error' | 'unloaded'

export type DaemonEvent =
  | { type: 'download.progress'; id: string; done_bytes: number; total_bytes: number; bytes_per_sec: number }
  | { type: 'download.status'; id: string; status: DownloadStatus; error: string | null }
  | { type: 'model.added'; id: string }
  | { type: 'model.removed'; id: string }
  | {
      type: 'runtime.status'
      model_id: string
      state: RuntimeState
      error: string | null
      /** Why the instance went away (`unloaded`) or failed. */
      reason?: UnloadReason
    }
  | { type: 'chat.completed'; model_id: string; tokens: number; tokens_per_sec: number }
  /** MLX engine install: one event per output `line`, then a final one with `done`. */
  | { type: 'mlx.install'; line?: string; done?: boolean; ok?: boolean; error?: string }
  | { type: 'chat.updated'; id: string; title: string }
  | {
      type: 'knowledge.document'
      collection_id: string
      document_id: string
      status: DocumentStatus
      /** Chunks embedded so far (of `total`) while indexing; the chunk count once ready. */
      chunks: number
      total: number
      error: string | null
    }
  /** A linked collection's folder sync changed its documents or its sync error. */
  | { type: 'knowledge.collection'; collection_id: string }
  /** Whole-Mac resource sample, every 2 s (not kept in the event log). */
  | { type: 'system.sample'; sample: SystemSample }
  /** Resource alert transition; `level` is `ok` when the condition cleared. */
  | {
      type: 'system.alert'
      kind: 'low_disk' | 'memory_pressure' | 'thermal'
      level: 'ok' | 'warn' | 'critical' | 'serious'
      message: string
    }
  /** An agent terminal session started or exited. */
  | { type: 'agent.session'; id: string; status: AgentSessionStatus; exit_code: number | null }
  /** Harness detection or connection state changed. */
  | { type: 'agent.harnesses' }
  /** An agent session's activity changed (not kept in the event log). */
  | { type: 'agent.activity'; id: string; activity: AgentActivity }

/** A coding-agent harness LocalLLM can launch (`GET /api/agents/harnesses`). */
export interface Harness {
  id: string
  name: string
  installed: boolean
  /** Resolved binary path when installed. */
  path: string | null
  /** The `localllm` provider is kept in this harness's config. */
  connected: boolean
  config_path: string
  /** Last config write failure, with a block the user can paste by hand. */
  config_error: string | null
  snippet: string | null
  install_command: string
  /** Can be started on a given model; only these take a starting prompt or run Arena lanes. */
  pins_model: boolean
}

export type AgentSessionStatus = 'running' | 'exited'

/** What the daemon reads from a session's terminal traffic; `attention` = finished a turn or rang the bell. */
export type AgentActivity = 'starting' | 'working' | 'idle' | 'attention' | 'exited'

/** A daemon-owned terminal session running an agent or an installer. */
export interface AgentSession {
  id: string
  kind: 'agent' | 'install'
  harness: string
  model_id: string | null
  model_name: string | null
  cwd: string
  title: string
  status: AgentSessionStatus
  exit_code: number | null
  started_at: string
  ended_at: string | null
  activity: AgentActivity
  /** Set when the session runs an Arena lane. */
  arena_id: string | null
  lane: number | null
  /** Commit the changes panel diffs against. */
  base_sha: string | null
}

/** A recently used agent folder, with the harness and model last launched there. */
export interface AgentFolder {
  path: string
  harness: string
  model_id: string | null
  last_used_at: string
  exists: boolean
}

/** One prompt run by 2–4 agent lanes, each in its own git worktree (`GET /api/agents/arenas`). */
export interface Arena {
  id: string
  repo: string
  /** Launch folder relative to `repo` ('' for the root). */
  subdir: string
  base_sha: string
  prompt: string
  created_at: string
  lanes: ArenaLane[]
}

export interface ArenaLane {
  lane: number
  harness: string
  model_id: string | null
  model_name: string | null
  worktree: string
  branch: string
  /** Newest session of the lane; null once it was closed. */
  session_id: string | null
  stats: { files: number; added: number; removed: number } | null
}

export interface ChangedFile {
  path: string
  /** Git status letter, `?` for untracked. */
  status: string
  /** null for binary files. */
  added: number | null
  removed: number | null
}

/** A session's working-tree changes since its base commit. */
export interface SessionChanges {
  git: boolean
  root: string | null
  base: string | null
  files: ChangedFile[]
  added: number
  removed: number
  truncated: boolean
}

export interface FileDiff {
  diff: string
  truncated: boolean
}

/** Whether agents on some models can stay loaded next to the running ones (`POST /api/agents/fit`). */
export interface AgentFit {
  verdict: 'ok' | 'evicts' | 'thrash'
  message: string
  need_bytes: number
  usable_bytes: number
  /** Titles of running sessions whose model would be pushed out. */
  affected: string[]
}

/** A daemon event as kept in the daemon's recent-event ring (`GET /api/events/recent`). */
export type LoggedEvent = Exclude<DaemonEvent, { type: 'download.progress' } | { type: 'system.sample' }> & { ts: string }

export interface Model {
  id: string
  source: string
  repo: string
  variant: string
  display_name: string
  primary_path: string
  mmproj_path: string | null
  size_bytes: number
  quant: string | null
  arch: string | null
  ctx_max: number | null
  has_vision: boolean
  load_ctx: number
  load_ngl: number
  added_at: string
  /** `gguf` runs on llama-server; `mlx` on mlx_lm.server (primary_path is the model directory). */
  format: 'gguf' | 'mlx'
  /** Embedding-only model (used by knowledge collections and /v1/embeddings), not for chat. */
  is_embedding: boolean
  loaded: boolean
  state: 'loading' | 'ready' | 'error' | null
  error: string | null
  /** Estimated f16 KV-cache bytes per context token (from GGUF metadata); null when unknown. */
  kv_bytes_per_token: number | null
  /** Largest context that fits the GPU budget with this model's weights; null when the KV size is unknown. */
  max_ctx_fit: number | null
  /** GPU memory when loaded ≈ memory_base_bytes + memory_per_token_bytes × context (weights, KV cache, compute buffers). */
  memory_base_bytes: number | null
  memory_per_token_bytes: number | null
  /** The memory curve was measured by llama.cpp rather than estimated. */
  memory_measured: boolean
  /** Seconds since the loaded instance was last used (0 while a request is in flight); null when not loaded. */
  idle_seconds: number | null
  /** In-flight requests holding the loaded instance. */
  leases: number
  /** When the model was last loaded or used; null if never since tracking began. */
  last_used_at: string | null
}

/** A model's place on one benchmark leaderboard: `rank` of `of` ranked models. */
export interface BenchRank {
  bench: string
  rank: number
  of: number
  value: number
}

/** A row of `GET /api/models/insights`. */
export interface ModelInsight {
  model_id: string
  /** Median decode tokens/s of the model's latest chat replies; null before any. */
  measured_tps: number | null
  measured_replies: number
  /** Decode tokens/s estimated from this Mac's memory bandwidth. */
  est_tps: number | null
  /** Repo the ranks belong to: the model's own or the nearest one it derives from. */
  ranked_as: string | null
  ranks: BenchRank[]
}

export type UnloadReason = 'idle' | 'evicted' | 'user' | 'crash'

export interface RuntimeInstance {
  model_id: string
  state: 'loading' | 'ready' | 'error'
  port: number
  error: string | null
  idle_seconds: number
  leases: number
  /** Server process id; null if unknown. */
  pid: number | null
}

// ---- System resources ----

export type Thermal = 'unknown' | 'nominal' | 'fair' | 'serious' | 'critical'

/** CPU and resident memory of a loaded model's server process. */
export interface ModelUsage {
  model_id: string
  pid: number
  /** Percent of one core (can exceed 100). */
  cpu_pct: number
  rss_bytes: number
}

export interface SystemSample {
  /** Unix milliseconds. */
  ts: number
  cpu_pct: number
  cores: number[]
  gpu_pct: number | null
  gpu_renderer_pct: number | null
  gpu_tiler_pct: number | null
  gpu_mem_bytes: number | null
  mem_total_bytes: number
  /** App + wired + compressed (Activity Monitor's "Memory Used"). */
  mem_used_bytes: number
  mem_available_bytes: number
  mem_app_bytes: number
  mem_wired_bytes: number
  mem_compressed_bytes: number
  mem_cached_bytes: number
  mem_free_bytes: number
  swap_total_bytes: number
  swap_used_bytes: number
  /** 0 unknown, 1 normal, 2 warn, 4 critical. */
  pressure: number
  disk_total_bytes: number
  disk_free_bytes: number
  disk_read_bps: number
  disk_write_bps: number
  thermal: Thermal
  models: ModelUsage[]
}

/** A performance level (e.g. `Super`, `Performance`) and its indices into `SystemSample.cores`. */
export interface CpuLevel {
  name: string
  cores: number[]
}

export interface LiveMetrics {
  topology: CpuLevel[]
  samples: SystemSample[]
}

/** One persisted bucket (`GET /api/system/history`); `ts` in unix seconds. */
export interface HistoryPoint {
  ts: number
  cpu_pct: number
  gpu_pct: number | null
  mem_used_bytes: number
  mem_wired_bytes: number
  mem_compressed_bytes: number
  swap_used_bytes: number
  pressure: number
  disk_free_bytes: number
  disk_read_bps: number
  disk_write_bps: number
  /** 0 unknown, 1 nominal, 2 fair, 3 serious, 4 critical. */
  thermal: number
}

export interface HistoryResponse {
  bucket_secs: number
  points: HistoryPoint[]
}

export type ProcessTag = 'daemon' | 'app' | 'model' | 'localllm'

export interface ProcessInfo {
  pid: number
  ppid: number | null
  name: string
  exe: string | null
  /** Outermost `.app` bundle the executable lives in. */
  app: string | null
  user_owned: boolean
  cpu_pct: number
  mem_bytes: number
  disk_read_bps: number
  disk_write_bps: number
  /** Unix seconds. */
  started_at: number
  tag: ProcessTag | null
  model_id: string | null
  /** Part of LocalLLM itself: cannot be stopped from the app. */
  protected: boolean
}

export interface KillResult {
  result: 'unloaded' | 'exited' | 'running'
  model_id: string | null
}

export interface AppUsage {
  name: string
  pid: number
  mem_bytes: number
  process_count: number
}

export interface Preflight {
  verdict: 'ok' | 'tight' | 'swap' | 'too_large'
  message: string
  need_bytes: number | null
  available_bytes: number
  freed_bytes: number
  swap_used_bytes: number
  pressure: number
  /** Model the load would evict. */
  evicts: string | null
  heavy_apps: AppUsage[]
}

export interface StorageInfo {
  volume: { mount: string; total_bytes: number; free_bytes: number }
  localllm: { key: string; label: string; path: string; bytes: number }[]
}

export interface CleanupItem {
  id: string
  kind: string
  label: string
  detail: string | null
  path: string | null
  bytes: number | null
  model_id: string | null
  /** LocalLLM model holding the same weights. */
  duplicate_of: string | null
  last_used_at: string | null
  loaded: boolean
  action: 'delete_model' | 'delete' | 'truncate' | 'empty_trash'
}

export interface CleanupGroup {
  key: 'models' | 'leftovers' | 'llm_stores' | 'system'
  label: string
  items: CleanupItem[]
}

export interface LargestResult {
  path: string
  parent: string | null
  entries: { id: string; name: string; path: string; bytes: number; is_dir: boolean; deletable: boolean }[]
  /** Children that could not be read. */
  skipped: number
}

export interface CleanupDeleteResult {
  freed_bytes: number
  results: { id: string; ok: boolean; freed_bytes: number; error: string | null }[]
}

/** `GET /api/logs`: `daemon` first, then models with a log file (newest first). */
export interface LogSource {
  /** `daemon` or `model:<model_id>`. */
  id: string
  name: string
  size: number
  modified: string | null
  /** Model sources only: the model server is loading or ready. */
  running?: boolean
}

export interface LogTail {
  lines: string[]
  size: number
  /** Older lines exist beyond the requested tail. */
  truncated: boolean
}

/** Chat param `context_strategy`: drop the oldest turns, summarize them, or send everything. */
export type ContextStrategy = 'truncate' | 'summarize' | 'off'

export interface Params {
  temperature: number
  top_p: number
  top_k: number
  min_p: number
  repeat_penalty: number
  max_tokens: number
  /** Ids of the MCP servers whose tools this chat offers the model. */
  mcp_servers?: string[]
  /** What happens when the history outgrows the context window (default `truncate`). */
  context_strategy?: ContextStrategy
  /** Absolute folder the model may read (and edit / run commands in unless `workspace_access` is 'read'); null/absent = off. */
  workspace?: string | null
  /** Workspace access: 'read' offers only list/read/search tools; absent = read & edit. */
  workspace_access?: 'read' | 'edit'
  /** Session notes (the model's memory for this chat) are on unless false. */
  notes?: boolean
  [k: string]: unknown
}

export type NoteKind = 'fact' | 'decision' | 'todo' | 'done'

/** One session note of a chat, numbered `#n` within it. */
export interface Note {
  n: number
  kind: NoteKind
  text: string
  author: 'model' | 'user'
  created_at: string
  updated_at: string
}

export interface Chat {
  id: string
  title: string
  model_id: string | null
  system_prompt: string
  params: Params
  created_at: string
  updated_at: string
  pinned: boolean
  folder_id: string | null
}

export interface Folder {
  id: string
  name: string
  sort: number
  created_at: string
  chat_count: number
}

export type AttachmentKind = 'image' | 'pdf' | 'text' | 'document'

export interface AttachmentRef {
  id: string
  kind: AttachmentKind
  name: string
}

export interface Attachment extends AttachmentRef {
  chars: number
  truncated: boolean
}

export interface Stats {
  tokens: number
  tokens_per_sec: number
  ttft_ms: number
  /** Prompt tokens of the request (absent on replies recorded before this field existed). */
  prompt_tokens?: number
}

export interface ThroughputSample extends Stats {
  model_id: string | null
  created_at: string
}

/** `GET /api/stats/recent`: newest-first assistant reply stats plus today's totals. */
export interface StatsSummary {
  samples: ThroughputSample[]
  today_tokens: number
  today_replies: number
}

export interface Message {
  id: string
  chat_id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  reasoning: string | null
  attachments: AttachmentRef[]
  stats: Stats | null
  /** Tools the model used while writing this reply (assistant messages). */
  tools: ToolTrace[]
  created_at: string
}

export interface ChatSearchHit {
  chat_id: string
  title: string
  snippet: string
  updated_at: string
}

/** A web page cited in a reply; `[n]` in the answer refers to it. */
export interface WebSource {
  n: number
  title: string
  url: string
}

/** One tool call the harness executed (web_search, web_fetch, or an rly `browser` call). */
export interface ToolTrace {
  id: string
  name: string
  arguments: unknown
  ok: boolean
  summary: string
  sources: WebSource[]
  preview: string
}

export type ChatEvent =
  | { type: 'status'; state: 'loading' | 'ready' }
  | { type: 'delta'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'tool_call'; id: string; name: string; arguments: unknown }
  | { type: 'tool_result'; tool: ToolTrace }
  | { type: 'notice'; message: string }
  | ToolApprovalEvent
  | { type: 'done'; message_id: string | null; stats: Stats }
  | { type: 'error'; message: string }

/** `GET /api/integrations/rly`: the connected rly browser session, if any. */
export interface RlyStatus {
  connected: boolean
  /** Relay host and shortened token, e.g. "rly.ems.works · rly_twvb…". */
  session: string | null
  tools: string[]
  error: string | null
}

/** A tool call waiting for the user (`POST /api/tool-approvals/{id}` `{approve, always?}`). */
export interface ToolApprovalEvent {
  type: 'tool_approval'
  /** Approval id. */
  id: string
  /** The announced `tool_call` this approval gates. */
  call_id: string
  name: string
  arguments: unknown
  /** MCP server name for MCP tools. */
  server: string | null
  kind: 'web' | 'browser' | 'mcp' | 'workspace'
  /** Workspace folder for workspace tools. */
  workspace: string | null
}

export type ToolApprovalMode = 'ask' | 'always' | 'never'

export interface McpToolInfo {
  name: string
  description: string
}

/** `GET /api/mcp/servers`: a user-configured MCP server and its connection state. */
export interface McpServer {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args: string[]
  env: Record<string, string>
  url: string | null
  headers: Record<string, string>
  enabled: boolean
  auto_approve: boolean
  created_at: string
  status: 'connected' | 'error' | 'idle'
  error: string | null
  /** Known once the server was reached. */
  tools: McpToolInfo[] | null
}

/** `POST /api/mcp/import` reply. */
export interface McpImportResult {
  created: McpServer[]
  skipped: { name: string; reason: string }[]
}

export interface Settings {
  openai_server_enabled: boolean
  openai_server_port: number
  openai_server_running: boolean
  /** Unload models idle this long; 0 = never. */
  idle_unload_minutes: number
  /** Approval prompts before tool calls: browser + MCP (`ask`), every tool, or none. */
  tool_approval: ToolApprovalMode
}

export interface HfTokenStatus {
  set: boolean
  user: string | null
}

export type ModelFormat = 'gguf' | 'mlx'

/** `mlx_lm` runs text models, `mlx_vlm` vision-language models (with image input). */
export type MlxEngine = 'mlx_lm' | 'mlx_vlm'

export interface MlxEngineStatus {
  available: boolean
  path: string | null
  /** `path` was set by the user rather than auto-detected. */
  custom_path: boolean
  version: string | null
  error: string | null
}

/** `GET /api/mlx`: the text engine's fields at the top level, the vision engine under `vision`. */
export interface MlxStatus extends MlxEngineStatus {
  /** macOS on Apple Silicon. */
  supported: boolean
  vision: MlxEngineStatus
  uv_available: boolean
  installing: boolean
  /** Engine of the current or last install (whose output is `install_log`). */
  install_engine: MlxEngine | null
  /** Output of the current or last install. */
  install_log: string[]
}

/** A knowledge collection (`GET /api/collections`). */
export interface Collection {
  id: string
  name: string
  /** Embedding model; null = keyword search only. */
  embed_model_id: string | null
  /** Vector size, known once a document is embedded. */
  dims: number | null
  created_at: string
  documents: number
  chunks: number
  /** Documents queued or indexing. */
  pending: number
  /** Linked folder kept in sync; null = not linked. */
  folder: string | null
  synced_at: string | null
  sync_error: string | null
}

/** POST /api/collections/{id}/sync */
export interface SyncResult {
  added: number
  updated: number
  removed: number
  unchanged: number
  skipped: number
}

export type DocumentStatus = 'queued' | 'indexing' | 'ready' | 'failed'

export interface KnowledgeDocument {
  id: string
  collection_id: string
  name: string
  /** Source file for documents added by path (re-read on reindex); null for uploads. */
  source_path: string | null
  chars: number
  chunks: number
  status: DocumentStatus
  error: string | null
  created_at: string
}

/** `GET /api/documents/{id}`: a document with its chunk texts. */
export interface DocumentDetail {
  document: KnowledgeDocument
  chunks: { idx: number; text: string }[]
}

export interface KnowledgeHit {
  chunk_id: number
  document_id: string
  document_name: string
  collection_id: string
  idx: number
  /** Reciprocal-rank-fusion score. */
  score: number
  /** Cosine similarity; null for keyword-only matches. */
  similarity: number | null
  text: string
}

/** `GET /api/collections/search?q=&ids=&k=` */
export interface KnowledgeSearch {
  hits: KnowledgeHit[]
  notices: string[]
}

/** `POST /api/collections/{id}/documents/from-path` */
export interface FromPathsResult {
  documents: KnowledgeDocument[]
  skipped: number
}

// ---- System optimizer (`POST /api/system/optimize`) ----

export type OptimizeActionKind = 'unload_model' | 'quit_app' | 'stop_process' | 'clean'

/** An action of the optimizer's plan, checked by the daemon against the snapshot. */
export interface PlannedAction {
  id: string
  kind: OptimizeActionKind
  target: string
  label: string
  reason: string
  /** Disk a clean frees, or memory a model / app / process holds. */
  bytes: number | null
  /** Waits for the user even when safe actions are applied automatically. */
  needs_confirm: boolean
}

export type OptimizeStepKey = 'snapshot' | 'model' | 'analyze' | 'unload' | 'apply'

export type OptimizeEvent =
  | { type: 'step'; key: OptimizeStepKey; label: string; state: 'running' | 'done' | 'skipped' | 'failed' }
  | { type: 'plan'; summary: string; actions: PlannedAction[] }
  | { type: 'applied'; id: string; ok: boolean; detail: string; freed_bytes: number }
  | { type: 'done'; memory_before: number | null; memory_after: number | null; freed_bytes: number }
  | { type: 'error'; message: string }

/** `POST /api/system/optimize/apply` result row. */
export interface OptimizeApplyResult {
  kind: OptimizeActionKind
  target: string
  ok: boolean
  detail: string
  freed_bytes: number
}
