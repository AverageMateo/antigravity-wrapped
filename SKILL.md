---
name: antigravity-wrapped
description: Use when someone says "antigravity wrapped", "/antigravity-wrapped", "agy wrapped", "my year with Antigravity", or asks for a Spotify Wrapped style recap of their Antigravity or agy CLI usage. Reads local Antigravity Desktop, agy CLI, and Antigravity IDE transcripts and SQLite metadata on this computer, then builds a self-contained Wrapped story page with music, a guess-the-number quiz, an Antigravity personality, surface breakdown, and a shareable 1080x1920 summary card. Nothing is uploaded.
argument-hint: [--year 2026] [--name Alex] [--source all|app|cli|ide]
---

# Antigravity Wrapped

One command turns a person's Antigravity and `agy` CLI history into a Spotify Wrapped style story: full-screen animated slides with a live Web Audio soundtrack, a quiz, a surface breakdown (Desktop App vs `agy` CLI vs IDE), an Antigravity personality, and a shareable 1080x1920 PNG summary card. Everything runs locally on their computer with zero dependencies and zero uploads.

## Sources read locally

- **Antigravity Desktop**: `~/.gemini/antigravity/brain/*/.system_generated/logs/` and `conversation_summaries.db` / `conversations/*.db`
- **Antigravity CLI (`agy`)**: `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/`, `history.jsonl`, and `conversation_summaries.db` / `conversations/*.db`
- **Antigravity IDE** (when present): `~/.gemini/antigravity-ide/brain/*/.system_generated/logs/` and `conversations/*.db`

## Run it

1. Check Node is installed (Node 22.5+ recommended so built-in `node:sqlite` can read workspace metadata and older model/token metadata from `*.db`; Node 18+ still works for JSONL-only parsing):

   ```bash
   node --version
   ```

2. Build the Wrapped page. Pass any options the user asked for (`--year`, `--name`, `--source`, `--out`, `--no-open`):

   ```bash
   node "<this skill folder>/scripts/wrapped.mjs"
   ```

   - `--no-open` skips opening the browser.
   - `--out <dir>` changes output location (default `~/antigravity-wrapped/`).
   - `--source all|app|cli|ide` filters which Antigravity surface(s) to include.
   - `--year 2025` builds an earlier year if transcripts reach back that far.
   - `--json` writes the computed JSON summary to stdout without generating HTML.

3. Read the JSON written next to the page (`~/antigravity-wrapped/antigravity-wrapped-<year>.json`) and share a brief teaser without spoiling the reveals (for example: active hours, top model, surface split, and that a personality is waiting at the end), along with the clickable path to the generated HTML page.

## What's in the story

Cover, first prompt of the year (typed out), days active across twelve monthly calendars with longest streak, a guess-the-hours/prompts quiz, hours with Antigravity, prompts & word count (shelf of novels), top model reveal, top projects, most-played skills (or custom slash commands), Antigravity's toolbox, use-case genres, programming languages, the Antigravity clock, biggest day, receipts (please, thank you, errors survived, commits, subagents, lines written), estimated API-price value, surface breakdown (Desktop App vs `agy` CLI vs IDE), Antigravity personality (12 archetypes + 4-letter code), and the 1080x1920 share card.

Controls: tap the right side to go forward, left side to go back, press and hold to pause. Arrow keys, space, `p` (pause), and `m` (mute) work on desktop. `?mute=1` starts muted; `?demo=1` shows sample data.

## Privacy

- Reads only local files under `~/.gemini/` (or `$ANTIGRAVITY_HOME`). Nothing leaves the machine.
- The HTML story includes the first prompt of the year and inferred/workspace project names. The exported PNG share card omits prompt text and project names so it is safe to share publicly.
