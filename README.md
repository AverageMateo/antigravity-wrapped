# Antigravity Wrapped

Your year with **Antigravity** and **Antigravity CLI (`agy`)**, told like Spotify Wrapped.

Run `/antigravity-wrapped` (or execute the script directly) to turn the local conversation history already on your computer into a self-contained interactive story: active hours, top model, most-played skills, top projects, Desktop vs `agy` CLI breakdown, receipts, and your Antigravity personality — complete with a synthesized Web Audio soundtrack and a 1080x1920 share card.

Adapted from [nateherkai/claude-wrapped](https://github.com/nateherkai/claude-wrapped) (MIT). An unofficial community project, not affiliated with Google or Spotify.

## What it reads

Everything stays on your machine. No API keys, no npm installs, no uploads:

- **Antigravity Desktop**: `~/.gemini/antigravity/` (`transcript_full.jsonl` / `transcript.jsonl`, `conversation_summaries.db`, `conversations/*.db`)
- **Antigravity CLI (`agy`)**: `~/.gemini/antigravity-cli/` (`transcript_full.jsonl` / `transcript.jsonl`, `history.jsonl`, `conversation_summaries.db`, `conversations/*.db`)
- **Antigravity IDE** (when present): `~/.gemini/antigravity-ide/`

## Install

Requires **Node.js 22.5+** (for built-in `node:sqlite` metadata reading; Node 18+ works for JSONL-only parsing).

Clone into your global Antigravity skills folder (or clone anywhere and symlink into `~/.gemini/config/skills/antigravity-wrapped`):

```bash
git clone https://github.com/AverageMateo/antigravity-wrapped ~/.gemini/config/skills/antigravity-wrapped
```

Or clone to your GitHub folder and symlink it:

```bash
git clone https://github.com/AverageMateo/antigravity-wrapped ~/Documents/GitHub/antigravity-wrapped
ln -s ~/Documents/GitHub/antigravity-wrapped ~/.gemini/config/skills/antigravity-wrapped
```

## Run

Inside Antigravity or `agy`, ask for your wrapped or run:

```
/antigravity-wrapped
```

Or run it directly from any terminal:

```bash
node ~/Documents/GitHub/antigravity-wrapped/scripts/wrapped.mjs
```

### Options

- `--year 2025` — Generate Wrapped for a specific year
- `--name Alex` — Override the display name on the cover & share card
- `--source all|app|cli|ide` — Scan all surfaces (default) or filter to one
- `--out <dir>` — Output directory (default `~/antigravity-wrapped/`)
- `--no-open` — Generate HTML + JSON without opening the browser
- `--json` — Print the JSON summary to stdout only

Output is saved as a single self-contained file at `~/antigravity-wrapped/antigravity-wrapped-<year>.html` alongside `antigravity-wrapped-<year>.json`.

## How project & older model detection works

- When sessions are launched from `~` (home directory) instead of a specific repo folder, `antigravity-wrapped` automatically infers the project name from the git repositories and directories touched by file/command tools in that session.
- For older conversations whose JSONL transcripts didn't record `model` or token counts, the scanner checks `conversations/<id>.db` (`gen_metadata` protobuf records) to recover model names and token totals without double-counting.

## Privacy

- All scanning happens locally in read-only mode.
- The HTML story includes your first prompt of the year and project names.
- The 1080x1920 PNG share card excludes prompt text and project names.

## License

MIT — adapted from [nateherkai/claude-wrapped](https://github.com/nateherkai/claude-wrapped).
Note: the upstream `assets/ais-logo-on-*.png` files present in the git history belong to AI Automation Society and are not used or rendered by Antigravity Wrapped.
