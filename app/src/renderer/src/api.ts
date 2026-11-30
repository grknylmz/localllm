import { fetchEventSource } from '@microsoft/fetch-event-source'
import type { Attachment, ChatEvent } from './types'

let baseUrl = ''
let token = ''

export function configureApi(info: { baseUrl: string; token: string }): void {
  baseUrl = info.baseUrl
  token = info.token
}

/** Error raised for non-2xx daemon responses; carries the `{error, message}` body. */
export class ApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function errorCode(err: unknown): string | null {
  return err instanceof ApiError ? err.code : null
}

/** WebSocket URL for a daemon path; browsers cannot set headers on sockets, so the token rides in the query. */
export function wsUrl(path: string): string {
  return `${baseUrl.replace(/^http/, 'ws')}${path}?token=${encodeURIComponent(token)}`
}

async function toApiError(res: Response): Promise<ApiError> {
  const text = await res.text().catch(() => '')
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown }
    const code = typeof body.error === 'string' ? body.error : `http_${res.status}`
    const message = typeof body.message === 'string' && body.message ? body.message : code
    return new ApiError(res.status, code, message)
  } catch {
    return new ApiError(res.status, `http_${res.status}`, text || res.statusText || `HTTP ${res.status}`)
  }
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: authHeaders() }
  if (body instanceof FormData) {
    init.body = body
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = authHeaders({ 'Content-Type': 'application/json' })
  }
  const res = await fetch(baseUrl + path, init)
  if (!res.ok) throw await toApiError(res)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T>(path: string) => request<T>('DELETE', path),

  async blob(path: string): Promise<Blob> {
    const res = await fetch(baseUrl + path, { headers: authHeaders() })
    if (!res.ok) throw await toApiError(res)
    return res.blob()
  },

  uploadFile(file: File): Promise<Attachment> {
    const form = new FormData()
    form.append('file', file, file.name)
    return request<Attachment>('POST', '/api/attachments', form)
  },

  attachFromPath(path: string): Promise<Attachment> {
    return request<Attachment>('POST', '/api/attachments/from-path', { path })
  }
}

interface StreamOptions<E> {
  method?: 'GET' | 'POST'
  body?: unknown
  signal?: AbortSignal
  onEvent: (event: E) => void
  onOpen?: () => void
}

/**
 * Consume an SSE endpoint whose events are `data: <json>` lines.
 * Resolves when the server closes the stream or the signal aborts; rejects on
 * HTTP errors (as ApiError) and network failures. Never auto-retries.
 */
export async function stream<E = ChatEvent>(path: string, opts: StreamOptions<E>): Promise<void> {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST')
  await fetchEventSource(baseUrl + path, {
    method,
    headers: authHeaders(
      opts.body === undefined ? { Accept: 'text/event-stream' } : { Accept: 'text/event-stream', 'Content-Type': 'application/json' }
    ),
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
    openWhenHidden: true,
    async onopen(res) {
      if (!res.ok) throw await toApiError(res)
      opts.onOpen?.()
    },
    onmessage(msg) {
      if (!msg.data) return
      let parsed: E
      try {
        parsed = JSON.parse(msg.data) as E
      } catch {
        return
      }
      opts.onEvent(parsed)
    },
    onerror(err) {
      // Rethrowing stops fetchEventSource's built-in retry loop.
      throw err
    }
  })
}

/** Stream a chat-style endpoint; returns once the stream ends. */
export function streamChat(
  path: string,
  body: unknown,
  signal: AbortSignal,
  onEvent: (e: ChatEvent) => void
): Promise<void> {
  return stream<ChatEvent>(path, { method: 'POST', body, signal, onEvent })
}
