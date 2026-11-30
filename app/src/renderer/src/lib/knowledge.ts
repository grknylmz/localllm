import { useQuery, type QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { api } from '../api'
import type { Collection, DaemonEvent, KnowledgeDocument } from '../types'

export function useCollections() {
  return useQuery({ queryKey: ['collections'], queryFn: () => api.get<Collection[]>('/api/collections') })
}

export function useDocuments(collectionId: string | null) {
  return useQuery({
    queryKey: ['documents', collectionId],
    queryFn: () => api.get<KnowledgeDocument[]>(`/api/collections/${collectionId}/documents`),
    enabled: !!collectionId
  })
}

/** Embedding progress of documents being indexed, by document id. */
export const useIndexing = create<Record<string, { chunks: number; total: number }>>(() => ({}))

/** Applies a `knowledge.document` event to the cached document lists and progress. */
export function applyKnowledgeEvent(event: Extract<DaemonEvent, { type: 'knowledge.document' }>, qc: QueryClient): void {
  const { document_id: id, status } = event
  qc.setQueryData<KnowledgeDocument[]>(['documents', event.collection_id], (list) =>
    list?.map((d) =>
      d.id === id ? { ...d, status, error: event.error, chunks: status === 'ready' ? event.chunks : d.chunks } : d
    )
  )
  if (status === 'indexing') {
    useIndexing.setState({ [id]: { chunks: event.chunks, total: event.total } })
  } else {
    useIndexing.setState((s) => {
      const { [id]: _done, ...rest } = s
      return rest
    }, true)
    void qc.invalidateQueries({ queryKey: ['collections'] })
    void qc.invalidateQueries({ queryKey: ['documents', event.collection_id] })
  }
}

/** `doc://<document_id>#<idx>` citation URLs of knowledge excerpts → the Knowledge page route. */
export function docRoute(url: string): string | null {
  const m = /^doc:\/\/([^#/?]+)(?:#(\d+))?$/.exec(url)
  if (!m) return null
  return `/knowledge?doc=${encodeURIComponent(m[1])}${m[2] ? `&chunk=${m[2]}` : ''}`
}
