# Discord Agent

A local-first, always-on AI teammate for a Discord server. It reads every channel through a free local model, speaks only when it helps, builds a profile of each teammate as an individual, sees images, sits in voice calls and posts meeting notes, and learns your crew's taste from reactions — all running on your own machine, costing nothing except when it actually decides to respond.

> Built on the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk) (the agent's "brain") + a local [Ollama](https://ollama.com) model (the free always-on gate) + local [whisper.cpp](https://github.com/ggerganov/whisper.cpp) (meeting transcription).

## How it works

Two layers:

- **Always-on listener** — a single Node process (the daemon) holding one Discord gateway connection. Every message is scored by a tiny **local** model (Ollama) for ~free. Idle cost is ~nothing.
- **On-demand brain** — when the gate (or a direct @/reply/DM/name) decides a response is warranted, it spins up the Claude Agent SDK, does the work with tools, posts, and tears down. You only spend model tokens when it actually speaks.

Features:
- **Triggers**: @mention, reply, DM, being named, conversation continuity (follow-ups keep reaching it), and a conservative **ambient** gate for unprompted-but-helpful chimes.
- **Personas** — builds and keeps a profile of each *individual* teammate (a classification, their communication style, expertise/focus, and notes), not a log of events. It updates profiles in-conversation and via a periodic local-model profiling pass, and tailors how it engages each person.
- **Self-learning** — reactions on its messages (👍/👎) tune *when* it chimes in, and deleting one of its unprompted messages teaches it a strong "not here".
- **Web** — search + URL reading.
- **Vision** — reads attached screenshots/images.
- **Initiative** — catches up on messages it missed while offline; surfaces hanging questions.
- **Voice meetings** — joins allowed voice channels, transcribes locally (speaker-attributed), and posts summary + decisions + action items when the call ends.
- **Menu-bar control** (macOS / SwiftBar) — a dot you click to pause/play.

## Requirements

- Node 20+ and [pnpm](https://pnpm.io)
- A Discord bot application + token ([discord.com/developers](https://discord.com/developers/applications)) with the **Server Members** and **Message Content** privileged intents enabled, invited to your server
- An Anthropic auth source for the Agent SDK (a Claude subscription via `claude` CLI login, or `ANTHROPIC_API_KEY`)
- [Ollama](https://ollama.com) for the local gate + learning embeddings
- `ffmpeg` and `whisper-cli` (whisper.cpp) for voice transcription (optional unless you want meetings)

## Setup

```bash
pnpm install

# config + registry (copy the templates, then edit)
cp config.example.json config.json
cp people.example.json people.json
cp .env.example .env            # add DISCORD_BOT_TOKEN + DISCORD_GUILD_ID

# local models
ollama pull llama3.2:3b         # the gate
ollama pull nomic-embed-text    # learning embeddings (reaction taste)

# whisper model (for voice) into ./models
mkdir -p models
curl -L -o models/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin

pnpm build
```

Edit `config.json`:
- `daemon.agentName` — what your agent is called (this is how it's named/triggered)
- `daemon.context` — any server-specific notes for the agent (channels to avoid, conventions, etc.)
- `daemon.voice.allowedChannels` / `notesChannel` — where it may sit and where notes go
- `daemon.voice.vocabHint` — your people/product/jargon names so transcription gets them right

## Running

The autonomous agent is the daemon:

```bash
node dist/daemon/index.js
```

For always-on, install it as a launchd agent — see `com.example.discord-agent.plist.example`. Then put your launchd label in `menubar/label.local` and point SwiftBar's plugin directory at `menubar/` for the status dot.

There's also a standalone MCP server (`dist/index.js`) exposing the Discord tools to an MCP client (e.g. Claude Code).

## Configuration & data

Everything personal lives in gitignored files: `.env` (token), `config.json`, `people.json`, `personas.json`, `learning.jsonl`, `watermarks.json`, logs, and `models/`. The repo ships only `*.example` templates — no secrets or server data.

## Versioning

Biblo can report his own version — ask him "what version are you on?" / "what's new?" and he'll reply with the version number, the date he was last updated, and what changed in the most recent update.

The single source of truth is `src/version.ts`. When shipping user-visible changes, bump it **in the same PR**: update `version` (semver), `date` (release date), and `changes` (short bullets describing *this* release). The running daemon also logs the version on startup.

## License

MIT — see LICENSE.
