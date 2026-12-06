---
name: agent-hours
description: Billable hours and worklog from coding-agent session logs (Claude Code, Codex, and Antigravity CLI, merged). Use when the user asks "how many hours", "what did I work on", "time tracking", "billing", "invoice summary", "Stunden", "woran habe ich gearbeitet", "Arbeitszeit", "Abrechnung", or wants a per-hour/per-day work summary for a period.
---

# agent-hours

Answer time-tracking and what-was-done questions by running the agent-hours
CLI (reads local session logs retroactively — zero setup) and interpreting
its output. Run it from the project directory the user asks about.

## Commands

Prefer the installed `agent-hours` executable when it is on PATH. Otherwise
replace it below with `npx agent-hours@latest`.

```bash
agent-hours --json                          # full three-state split, machine-readable
agent-hours --worklog --csv --by-day        # per-day: hours per state + description
agent-hours --worklog --csv                 # per-hour variant
agent-hours --json --since 2026-06-01 --until 2026-06-30
agent-hours --all-projects --source auto --split
agent-hours --source codex --timezone Europe/Berlin --worklog-json
agent-hours doctor                         # source, retention, and schema diagnostics
```

## How to answer

1. **"How many hours did I work?"** — run `--json`. Present the BAND, never a
   single number as truth: direct-interaction estimate, attention estimate
   (including evidence-weighted supervision), and inter-prompt upper estimate.
   Map the band to the `--json` keys: direct interaction = `handsOnHours`,
   attention = `attentionHours`, upper bound = `upperBoundHours`,
   AI = `aiAutonomousHours`, total = `totalHours`.
   Mention total agent runtime separately.
2. **"What did I work on?"** — run `--worklog --csv --by-day` (or per-hour for
   one day) and summarize the `Description` column in your own words.
   `--lang de` localizes CSV headers and the total-row label. Group descriptions
   by theme. This is free — do NOT pass --summarize unless the user asks.
3. **Invoice/billing export** — write the CSV to the requested location and
   state that browser, call, and unrelated editor time is absent. Reconcile
   that time from calendar or other records; do not invent a fixed markup.

## Notes

- For billing a client across repositories, use `agent-hours clients --client <name> --json`
  with configured client projects. The hourly cap includes all billable clients
  even when output is filtered; non-billable clients are excluded. Filtered JSON
  omits unassigned projects and combines other clients’ shared-hour minutes under
  `sharedWith.others`; filtered text omits the Unassigned footer.

- When hours look wrong or after an agent update, run `agent-hours doctor`
  (or `agent-hours doctor --json`). It is read-only and reports counts and
  schema names, source directories, binary versions, retention status, and the
  default config path, existence, validity, and counts. It never prints prompts,
  log content, client names, or project paths from the config.
- `--source auto` merges Claude Code, Codex, and Antigravity CLI into ONE
  timeline; parallel agents and agent-launched agents do not double-count
  wall-clock time. Use `--source agy` to report only Antigravity CLI.
- Codex reads both active `sessions` and `archived_sessions` from
  `CODEX_HOME` (default `~/.codex`) and deduplicates thread IDs and
  continuation segments.
- Antigravity CLI reads local conversations and their WALs from `AGY_HOME`
  (default `~/.gemini/antigravity-cli`) with Node’s built-in `node:sqlite`.
  Only inputs matched to interactive history can count as human prompts.
  Headless and subagent steps contribute agent work, not human presence.
- Voice input, question replies, and Claude AskUserQuestion answers count as
  human input. Away summaries and thread settings do not add timing events.
- External edited-file notices prove presence only if no other session,
  including subagents, edited the same normalized path in the previous 30 min.
- Claude Code prunes logs after cleanupPeriodDays (default 30) — if a range
  looks empty, say so and recommend raising it in ~/.claude/settings.json.
- Local date ranges and buckets use the system IANA timezone by default. Pass
  `--timezone Europe/Berlin` when a report must use a specific billing zone.
- Credited time sits right after an event, capped at 10 min (configurable
  via --cap/--prompt-cap). Ranges and hours clip intervals; adjacent ranges add
  up. The repeated DST hour has its own "HH:00 (repeated)" bucket. Hourly CSV
  minutes have one decimal. Streaming and mtime pruning speed up --since.
