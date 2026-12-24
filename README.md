# Alto

Desktop AI agent with an isolated Harness runtime, multi-provider orchestrator, scoped project memory, lazy skills (`SKILL.md`), built-in connectors (MCP), and one-click GitHub Releases auto-updates.

## Download

Download the latest Windows installer (`Alto-x.y.z-setup.exe`) from [GitHub Releases](https://github.com/tareknahas85-star/alto-ai/releases).

After installing, open **About & Updates** in the bottom of the sidebar anytime to check for and install newer versions directly inside Alto.

## Key Features

- **Isolated Harness Runtime:** Runs agent execution in a dedicated local process with strict IPC boundaries and safe recovery.
- **Multi-Provider Orchestrator:** Supports personal CLI accounts (Claude, ChatGPT Codex, Gemini) plus API providers (OpenRouter, APInex, NVIDIA NIM, Gemini, DeepSeek, Ollama, custom OpenAI-compatible endpoints).
- **Plan → Execute & Steps Drawer:** Tracks structured project steps, verification checks, and safe per-turn diffs with Undo.
- **Scoped Memory:** Global and per-project memory isolated per workspace, with optional auto-learning.
- **Lazy Skills & Connectors:** Progressive-disclosure `SKILL.md` library (with GitHub import) and on-demand MCP connectors.
- **Multimodal & Office:** Vision, image generation, voice transcription, and PDF / DOCX / XLSX / PPTX tools.
- **Bilingual UI (AR/EN):** Full RTL Levantine Arabic and LTR English interfaces with dark/light themes.

## Development

```bash
npm install
npm run dev        # Start in development mode
npm run typecheck  # TypeScript check (node + web)
npm test           # Run Harness & unit test suite
npm run build:win  # Build Windows NSIS installer into release/
```

## Author

- **Tarek Nahas**
- GitHub: https://github.com/tareknahas85-star
- Email: tareknahas@live.com
