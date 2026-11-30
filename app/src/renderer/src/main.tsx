import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import 'highlight.js/styles/github-dark.css'
import './index.css'
import { configureApi } from './api'
import App from './App'
import { startEvents } from './store/events'

async function boot(): Promise<void> {
  const root = createRoot(document.getElementById('root')!)
  try {
    configureApi(await window.localllm.getDaemonInfo())
  } catch (err) {
    root.render(
      <div className="p-8 text-sm text-red-300">
        Could not connect to the LocalLLM daemon: {err instanceof Error ? err.message : String(err)}
      </div>
    )
    return
  }

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { refetchOnWindowFocus: false, retry: 1, staleTime: 5_000 }
    }
  })
  startEvents(queryClient)

  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <HashRouter>
          <App />
        </HashRouter>
      </QueryClientProvider>
    </StrictMode>
  )
}

void boot()
