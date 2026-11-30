import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import type { Chat, Model } from '../types'
import { useLoadedModels, useModels } from './hooks'

export function useChats() {
  return useQuery({ queryKey: ['chats'], queryFn: () => api.get<Chat[]>('/api/chats') })
}

/** Model for a new chat: the most recent chat's model, else a loaded model, else the first in the library (embedding models excluded). */
export function useDefaultModelId(): string | null {
  const chats = useChats()
  const models = useModels()
  const loaded = useLoadedModels()
  const chatModels = (models.data ?? []).filter((m: Model) => !m.is_embedding)
  const installed = new Set(chatModels.map((m) => m.id))
  const recent = chats.data?.find((c) => c.model_id && installed.has(c.model_id))?.model_id
  return recent ?? loaded.find((m) => installed.has(m.id))?.id ?? chatModels[0]?.id ?? null
}

/**
 * Creates a chat and opens it. An `initialMessage` is handed to the chat view through router
 * state, which sends it once the view mounts.
 */
export function useStartChat() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const fallbackModel = useDefaultModelId()
  return useMutation({
    mutationFn: ({ modelId }: { modelId?: string | null; initialMessage?: string }) => {
      const id = modelId ?? fallbackModel
      return api.post<Chat>('/api/chats', id ? { model_id: id } : {})
    },
    onSuccess: (chat, { initialMessage }) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => [chat, ...(list ?? [])])
      navigate(`/chat/${chat.id}`, { state: initialMessage?.trim() ? { initialMessage: initialMessage.trim() } : null })
    }
  })
}
