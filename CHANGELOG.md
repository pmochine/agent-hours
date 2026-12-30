# Changelog

All notable changes are documented here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.9.0] - 2026-12-30

### Fixed

- Count `claude -p` sessions as machine work. Each prompt left an enqueue record that counted as a human message typed mid-turn, so scripts and agents added up to ten minutes of attention per run. Past reports can show fewer attention hours. Total time does not change.
- Count messages that agents send through T3 Code as machine work, in Claude and Codex sessions, without configuration. Typed T3 Code messages stay human, but their enqueue no longer proves mid-turn presence. If the last message before an interrupt in a T3 Code session was typed, the interrupt counts as human, otherwise as machine work.
- Count scheduled tasks that wait in the queue of an interactive Claude session as machine work. The later delivery was already ignored, but the enqueue before it still counted as a message typed mid-turn. A session with recurring wake-ups could gain up to ten minutes of attention per wake-up.
- Count queued messages whose enqueue record has no text. Newer Claude Code versions omit it for some messages, so typed input was missing. The later delivery now supplies the text and the sender.
- Leave these machine prompts out of worklogs.

### Added

- `humanRelayPrefixes` in the configuration marks your own messages that a bot forwards to `claude -p` or `codex exec`.
- Reports show how many T3 Code messages counted as human and as agent, and how many human messages were relayed to headless runs. JSON adds `t3Prompts` and `humanRelayedPrompts`.

## [0.8.0] - 2026-12-06

### Added

- Antigravity CLI (`agy`) as a third source. `--source agy` reports it alone, and `--source auto` merges it with Claude Code and Codex into one timeline. The adapter reads the local conversation databases in read-only mode with Node's built-in `node:sqlite`. Runtimes without it warn and skip agy.
- If the interactive history has an entry for an agy input, the input counts as a human prompt. Without an entry, it counts as machine work. Queued prompts match up to 30 minutes after you typed them. Headless runs, subagents, and relayed prompts count as machine work.
- Worklogs include agy prompts and file writes. Doctor reports agy conversation counts, SQLite availability, and inputs without a history entry.

## [0.7.1] - 2026-12-04

### Fixed

- Read truncated zstd prefixes on Node 24.22 and 26. These runtimes throw `Z_BUF_ERROR` for a truncated frame, so 0.7.0 counted compressed Codex logs as unreadable and dropped their time. The reader now reads more bytes and decodes again.

## [0.7.0] - 2026-11-15

### Fixed

- Read zstd-compressed Codex rollouts in active and archived sessions, restoring their time, prompts, and worklog evidence. Prefer plain copies when both exist. Doctor includes compressed logs on Node >= 22.15; older runtimes warn and skip them.

### Changed

- Identify clients and fields in report configuration errors, align client text tables, and include configured projects without sessions assigned to that client as zero-attention JSON entries. Doctor reports only config path, existence, validity, and counts, with a generic warning for invalid configs.
- Place direct-interaction tails at the end of each gap before the prompt or intervening event; hourly, daily, and range distributions shift while all-time sums remain unchanged. Range boundaries can make split-derived daily, CSV, JSON total, and Sum values differ from the idle-cap overview.

### Added

- `agent-hours clients` groups repositories by configured client, unions attention per client, and proportionally caps billable clients together at 60 minutes per clock hour. Includes project shares, unassigned repositories, client filtering, daily/hourly text and CSV views, JSON evidence, and configured client counts in doctor. Filtered output omits unassigned projects and anonymizes shared-hour peers as summed `others` minutes. Daily JSON includes three-decimal minute values alongside hours.
- Configurable relay prefixes via a local JSON config, `--config`, and repeatable `--relay-prefix` (leading whitespace is rejected); matching Claude and Codex prompts count as machine work across timing views while remaining worklog evidence. Matching allows one slash-command token after whitespace, image markers, and paste wrappers.
- Relay prefix metadata and relayed prompt counts in timing JSON, a human-readable count, and default config diagnostics in doctor that never expose config content or validation errors.

## [0.6.0] - 2026-10-05

### Fixed

- Session counts, parallel warnings, session tables, and pause details now reflect the requested range.
- Date-only `--until` includes the whole day across midnight DST jumps; timed `--until` is exclusive.
- Pruning a previous prompt's file preserves the first loaded reaction tail and watch weight.
- `--summarize` accepts fenced JSON replies with surrounding text.
- `--all-projects` separates Claude hash collisions by each file's canonical cwd and reports the latest activity before the range end.
- Doctor shares Codex source classification and recognizes bare subagent sources.
- Claude subagent classification uses the path relative to the project directory; relative edits without session cwd use the requested project path or stay relative.
- Codex metadata is accepted only in the first object record, preventing inherited metadata from creating sessions.

- External edited-file notices only prove human presence when no other session, including a subagent, edited the same normalized path in the previous 30 minutes.
- Totals drop where Claude away summaries and Codex thread settings previously padded pauses. Away summaries remain worklog evidence.
- Codex long threads now include continuation segments once, including archived copies; Claude workflow subagents now count as machine work.
- Codex voice input and question replies, and Claude `AskUserQuestion` answers, now count as human input.
- Date ranges and hourly buckets clip credited intervals, so adjacent ranges add up. The repeated DST hour has a separate bucket.

### Changed

- `--tz-offset` must be a finite multiple of 0.25 hours between -14 and 14.
- **Breaking:** CSV headers are English by default; use `--lang de` for the previous headers.
- Credited time sits immediately after an event; hourly worklog CSV minutes use one decimal.
- JSONL logs are streamed and `--since` prunes old files by modification time while retaining Codex base metadata for continuations.

### Added

- Read-only `agent-hours doctor` diagnostics with `--json`: source inventory, binary versions, retention warnings, a bounded schema canary, structure checks, and passive-record candidates.
- Shared edit extraction for timelines and worklogs, with cwd resolution and NFC normalization for presence comparisons.

### Removed

- Legacy binary split and its parity test; the three-state interval model is the supported split.

## [0.5.0] - 2026-09-10

- Robust Codex support: archived sessions, subagent and MCP sources, multipart prompts, deduplication by session.
- IANA time zones with daylight-saving-aware ranges and buckets; `--tz-offset` kept as a fixed-offset mode.

## [0.4.0] - 2026-06-18

- `install` checks Claude log retention and offers a safe increase to 365 days.

## [0.3.1] - 2026-06-13

- Project matching handles directories with special characters (non-alphanumeric replacement and NFC normalization).

## [0.3.0] - 2026-06-12

- First public release: merged Claude and Codex timelines, the three-state human/AI split, hourly worklogs, CSV/JSON exports, agent skill installation and the Claude Code plugin.
