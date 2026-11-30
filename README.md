# LocalLLM

**Run open-weight LLMs on your Mac and see exactly how fast and how good they are.** LocalLLM is a native desktop app for Apple Silicon. It finds models on Hugging Face, Ollama and ModelScope, tells you whether they fit your Mac's memory and how fast they will run, downloads them, and serves them through llama.cpp (GGUF) or MLX. Everything runs locally.

[![Desktop build](https://github.com/grknylmz/localllm/actions/workflows/desktop.yml/badge.svg)](https://github.com/grknylmz/localllm/actions/workflows/desktop.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Chat with live throughput, context and session notes](docs/screenshots/chat.png)

## Why

Local inference tools usually make you guess: will this 35B model fit in 64 GB? Is the Q4 build fast enough to use? Is it any better than the 9B one already on disk? LocalLLM answers those questions before you download anything and keeps measuring them after:

- **Fit**: each build is checked against your GPU memory budget (Metal working-set limit), including the KV cache at your chosen context length.
- **Speed**: decode tokens/s is estimated from your chip's memory bandwidth and the weights read per token (MoE-aware). After you chat, the measured median replaces the estimate.
- **Quality**: models are ranked on Hugging Face benchmark leaderboards (SWE-bench Verified, Terminal-Bench, GPQA, HLE, MMLU-Pro, AIME, IFBench). Quantized and fine-tuned builds show the rank of the model they derive from.

## Features

| | |
|---|---|
| **Discover** | Search Hugging Face, Ollama and ModelScope; filter by runtime (GGUF / MLX), task, size and "fits my Mac"; rank by benchmark score. |
| **Library** | A unified-memory map of what is loaded, per-model footprint (weights + KV), speed and benchmark ranks; load, unload, set context length. |
| **Chat** | Streaming chat with thinking blocks, attachments (images, PDF, Office files), branching, regeneration, context strategies (truncate / summarize), and session notes the model keeps itself. Side panels resize and collapse. |
| **Tools** | Web search and fetch, your own Chrome via [rly](https://rly.ems.works), MCP servers, and a workspace folder the model can read and edit, with per-tool approval. |
| **Compare** | Send one prompt to two models side by side and race their throughput. |
| **Agents** | Launch coding agents (omp, pi, opencode) on local models in a terminal, or run an Arena: one task, 2–4 agent × model lanes, each in its own git worktree. |
| **Knowledge** | Local document collections (RAG) with folder sync, usable from chat and `/v1/embeddings`. |
| **System** | CPU, GPU, memory, disk and thermal monitoring, a process list, cleanup of caches, and a one-click optimizer that frees memory for models. |
| **API** | An OpenAI-compatible server on `http://127.0.0.1:11435/v1` (`/models`, `/chat/completions`, `/completions`, `/embeddings`) for your other tools. |

## Screenshots

| Mission control | Discover by benchmark |
|---|---|
| ![Home](docs/screenshots/home.png) | ![Discover leaderboard](docs/screenshots/discover.png) |

| Library: memory, speed and ranks | Compare two models |
|---|---|
| ![Library](docs/screenshots/library.png) | ![Compare](docs/screenshots/compare.png) |

![System monitor](docs/screenshots/system.png)

## Install

Requirements: a Mac with Apple Silicon (M1 or later). GGUF models run on the bundled llama.cpp. For MLX models the app installs the MLX engine (`mlx-lm`) when you first need it, using [uv](https://docs.astral.sh/uv/) if present, else `python3 -m pip`.

1. Download the latest `LocalLLM-<version>-arm64.dmg` from [Releases](https://github.com/grknylmz/localllm/releases/latest) (or the `LocalLLM-macos-arm64` artifact of the latest [Desktop build](https://github.com/grknylmz/localllm/actions/workflows/desktop.yml)).
2. Drag **LocalLLM** to Applications.
3. The app is not signed with an Apple Developer ID yet, so macOS blocks the first launch. Clear the quarantine flag once:

   ```sh
   xattr -dr com.apple.quarantine /Applications/LocalLLM.app
   ```

## Build from source

You need Rust (stable), Node.js 22+ and Xcode command-line tools.

```sh
npm run fetch-llama          # pinned llama.cpp build (see llama.version) into app/resources/llama
npm --prefix app ci
npm run dev                  # builds the daemon, starts the app with hot reload
npm run build                # release daemon + app → app/dist/LocalLLM-<version>-arm64.dmg
```

Checks:

```sh
cargo test --manifest-path daemon/Cargo.toml
npm --prefix app run typecheck
npm run e2e                  # end-to-end cases against a real app instance (needs local models)
```

## How it works

```mermaid
flowchart LR
  UI[Electron + React UI] -- HTTP / SSE --> D[Rust daemon<br/>axum + SQLite]
  D -- spawns --> L[llama-server<br/>GGUF]
  D -- spawns --> M[mlx_lm / mlx_vlm<br/>MLX]
  D -- downloads --> H[(Hugging Face<br/>Ollama · ModelScope)]
  Apps[Other apps] -- OpenAI API :11435 --> D
```

- `daemon/`: the Rust backend. It owns the model library, downloads, model processes, chats (SQLite), tools, knowledge indexing, system metrics and the OpenAI-compatible server.
- `app/`: the Electron shell and React UI. The main process starts the daemon and the renderer talks to it over a token-authenticated local HTTP API.
- `e2e/`: end-to-end cases that drive the real app over the Chrome DevTools Protocol.

Data lives in `~/Library/Application Support/LocalLLM` (database, models, logs).

## License

[MIT](LICENSE)
