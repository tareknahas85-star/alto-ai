# Alto Clean

A clean, isolated-Harness desktop AI agent built with a **pure-Node Harness runtime**, a **thin Electron shell**, and a **bilingual React UI** (Levantine/Shami Arabic RTL & 100% English LTR) featuring the **TaNa Lab** visual identity.

## Architecture

- **`src/harness/` (100% pure Node — zero `electron` imports):**
  - `server.ts`: Local authenticated HTTP + WebSocket server (`/v1/*` routes + `/v1/events`)
  - `agent-loop.ts`: Multi-step tool-calling loop with mid-run Inbox injection, compaction checkpoints, `AGENTS.md`/`CLAUDE.md` project rules loading, and live CLI tool event streaming
  - `providers.ts` & `cli-providers.ts`: OpenAI-compatible API providers (OpenRouter, APInex, NVIDIA NIM, DeepSeek, OpenAI, Anthropic, Gemini, Ollama, Custom) + official local CLI engines (`claude`, `codex`, `gemini`)
  - `orchestrator.ts`: Intent-aware model routing (including Shami action verbs & continuation memory) with `auto`, `manual`, and `plan_execute` modes
  - `permissions.ts`: Default-deny approval gate (`smart` / `strict` / `auto`) with full-command inspection and per-command session grants
  - `builtin-tools.ts`, `web-tools.ts`, `office-tools.ts`, `media-tools.ts`, `voice.ts`, `jobs.ts`: Confined filesystem, PowerShell/sh execution (with PowerShell 5.1 `&&` translation), SSRF-hardened web fetch/search, PDF/DOCX/XLSX/PPTX read/write, multimodal media & Google Gemini voice transcription, and background dev-server jobs
  - `mcp.ts` & `connectors.ts`: Lazy stdio MCP client with AES-256-GCM encrypted env storage, pagination, hashed <=64-char tool names, and fair per-server quotas
  - `memory.ts` & `skills.ts`: Project-scoped auto-learning memory (secret-leak protected) and lazy `SKILL.md` skills with direct GitHub import (disabled by default until reviewed)
  - `checkpoints.ts`: Atomic per-turn raw-byte snapshots, diff viewer, and safe undo that refuses to overwrite user-edited files without confirmation
- **`src/main/` (Thin Electron Shell):**
  - Isolated `utilityProcess` supervisor with `postMessage` secret init (no tokens in child env), auto-restart coalescing, recovery window, audio-only mic permission, navigation blocking, and **exactly 10 desktop IPC channels**.
- **`src/renderer/` (React UI):**
  - Full Shami Arabic (`ar`, RTL) & English (`en`, LTR) support, live diffs + Open File/Folder quick buttons, per-session composer drafts, background desktop notifications, and first-run language picker.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev
```

## Packaging (Windows)

```bash
npm run build:win
```

> **Windows SmartScreen Notice:** Because unsigned personal builds are not signed with an EV code-signing certificate, Windows SmartScreen may show *"Windows protected your PC"* on first launch. Click **More info → Run anyway** only if you built or downloaded the installer from a trusted source.

## Intermediary Disclaimer

Alto Clean is an independent local desktop interface. All AI responses, tool calls, and external API/MCP requests are routed directly through the providers, API keys, or official CLI accounts that **you** configure. Always review generated commands and file changes before approving sensitive actions.

## License

MIT — see [LICENSE](LICENSE).
