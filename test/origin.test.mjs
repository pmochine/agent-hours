import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProject, mergeEvents, computeRefinedSplit, projectToHash } from "../dist/core.js";
import { loadCodexSessions } from "../dist/sources/codex.js";
import { collectWorklog, collectCodexWorklog } from "../dist/worklog.js";
import { loadConfig } from "../dist/config.js";

const at = (minute) => new Date(Date.UTC(2026, 5, 1, 10, minute)).toISOString();
const cwd = "/tmp/origin-project";
const TOOL = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nReview the fixture.";
const THREAD = '[T3 Code: the agent in T3 thread "00000000-0000" sent this message, not the user.]\n\nReview the fixture.';
const DONE = 'Delegated task finished. Read the result with task_status {"taskId":"node:fixture"}.';
const options = { capMinutes: 10, promptCapMinutes: 10 };

function withDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-origin-"));
  try { return run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** SDK sessions enqueue each prompt first; only later records carry the entrypoint. */
function claudeTurn(entrypoint, minute, content) {
  return [
    { type: "queue-operation", operation: "enqueue", content, timestamp: at(minute) },
    { type: "user", promptSource: "sdk", entrypoint, cwd, message: { role: "user", content }, timestamp: at(minute) },
    { type: "assistant", entrypoint, cwd, message: { content: [] }, timestamp: at(minute + 1) },
  ];
}
const interrupt = (entrypoint, minute) => ({ type: "user", entrypoint, cwd, timestamp: at(minute),
  message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });

function claude(dir, files, loadOptions = {}) {
  const project = path.join(dir, projectToHash(cwd));
  fs.mkdirSync(project, { recursive: true });
  files.forEach((records, i) => fs.writeFileSync(path.join(project, `s${i}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n")));
  const events = mergeEvents(loadProject(project, loadOptions));
  const log = collectWorklog(project, -Infinity, Infinity, "UTC", undefined, true, loadOptions);
  return { events, prompts: events.filter((e) => e.kind === "prompt"), topics: [...log.values()].flatMap((h) => h.prompts), split: computeRefinedSplit(events, options) };
}

function codex(dir, meta, texts, loadOptions = {}) {
  const message = (role, text, minute) => ({ type: "response_item", timestamp: at(minute), payload: { type: "message", role, content: [{ type: "input_text", text }] } });
  fs.writeFileSync(path.join(dir, "rollout.jsonl"), [
    { type: "session_meta", timestamp: at(0), payload: { id: "origin", cwd, ...meta } },
    ...texts.flatMap((text, i) => [message("user", text, i * 5 + 1), message("assistant", "Done.", i * 5 + 2)]),
  ].map((r) => JSON.stringify(r)).join("\n"));
  const events = mergeEvents(loadCodexSessions(cwd, loadOptions, dir));
  const log = collectCodexWorklog(cwd, -Infinity, Infinity, "UTC", dir, loadOptions);
  return { events, prompts: events.filter((e) => e.kind === "prompt"), topics: [...log.values()].flatMap((h) => h.prompts) };
}

test("claude -p sessions are machine work but keep their runtime", () => withDir((dir) => {
  const files = [0, 5, 10, 15].map((minute) => claudeTurn("sdk-cli", minute, "Check the fixture."));
  files[3].push(interrupt("sdk-cli", 17), { type: "attachment", entrypoint: "sdk-cli", attachment: { type: "edited_text_file", filename: "a.txt" }, timestamp: at(18) });
  const { events, topics, split } = claude(dir, files);
  assert.equal(events.length, 14);
  assert.ok(events.every((e) => e.kind === "work" && !e.presence && !e.midTurn));
  assert.equal(split.attentionMinutes, 0);
  assert.equal(split.totalMinutes, 18);
  assert.deepEqual(topics, []);
}));

test("a human relay in claude -p counts once, without mid-turn proof", () => withDir((dir) => {
  const { prompts, topics, split } = claude(dir, [
    claudeTurn("sdk-cli", 0, "[human] Start the fixture."),
    claudeTurn("sdk-cli", 5, "Heartbeat."),
    claudeTurn("sdk-cli", 8, "[human] Continue the fixture."),
  ], { humanRelayPrefixes: ["[human]"] });
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((e) => e.presence && e.via === "human-relay" && !e.midTurn));
  assert.deepEqual(topics, ["[human] Start the fixture.", "[human] Continue the fixture."]);
  // A new session has no output to react to, so no duration is invented.
  assert.equal(split.attentionMinutes, 0);
}));

test("exclusions win over human relays", () => withDir((dir) => {
  const { events } = claude(dir, [claudeTurn("sdk-cli", 0, "[human] Start.")], { relayPrefixes: ["[human]"], humanRelayPrefixes: ["[human]"] });
  assert.equal(events[0].kind, "work");
  assert.equal(events[0].relayed, true);
}));

test("T3 Code messages from agents are machine work and typed ones stay human", () => withDir((dir) => {
  const { events, prompts, topics, split } = claude(dir, [[
    ...claudeTurn("t3-code", 0, TOOL), ...claudeTurn("t3-code", 5, THREAD),
    ...claudeTurn("t3-code", 10, "Start the fixture."), ...claudeTurn("t3-code", 17, "Continue the fixture."),
  ]]);
  assert.deepEqual(prompts.map((e) => new Date(e.ts).toISOString()), [at(10), at(17)]);
  assert.ok(prompts.every((e) => e.presence && e.via === "t3" && !e.midTurn));
  assert.equal(events.filter((e) => e.relayed && e.via === "t3").length, 2);
  assert.deepEqual(topics, ["Start the fixture.", "Continue the fixture."]);
  // Output at minute 6 and 11: reactions of 4 (no earlier prompt) and 6 minutes.
  assert.equal(split.attentionMinutes, 6);
}));

test("a T3 Code interrupt is human only right after a typed message", () => withDir((dir) => {
  const agentOnly = [...claudeTurn("t3-code", 0, THREAD), interrupt("t3-code", 2)];
  assert.equal(claude(path.join(dir, "a"), [agentOnly]).prompts.length, 0);
  const typed = [...claudeTurn("t3-code", 0, "Start the fixture."), interrupt("t3-code", 2)];
  assert.equal(claude(path.join(dir, "b"), [typed]).prompts.length, 2);
  const later = [...claudeTurn("t3-code", 0, "Start the fixture."), ...claudeTurn("t3-code", 5, THREAD), interrupt("t3-code", 7)];
  assert.equal(claude(path.join(dir, "c"), [later]).prompts.length, 1);
}));

test("T3 markers outside T3 Code sessions stay human", () => withDir((dir) => {
  const { prompts } = claude(dir, [[
    { type: "queue-operation", operation: "enqueue", content: TOOL, timestamp: at(0) },
    { type: "assistant", entrypoint: "cli", cwd, message: { content: [] }, timestamp: at(1) },
  ]]);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].midTurn, true);
}));

test("T3 Code delegation notices in Codex are machine work", () => withDir((dir) => {
  const { events, prompts, topics } = codex(dir, { source: "vscode", originator: "T3 Code" }, ["Start the fixture.", DONE, TOOL]);
  assert.equal(prompts.length, 1);
  assert.equal(events.filter((e) => e.relayed && !e.presence && e.via === "t3").length, 2);
  assert.deepEqual(topics, ["Start the fixture."]);
  assert.equal(codex(dir, { source: "vscode", originator: "Codex Desktop" }, [DONE]).prompts.length, 1);
}));

test("codex exec honors human relays, except in subagents and Claude-started runs", () => withDir((dir) => {
  const texts = ["[human] Start the fixture.", "Heartbeat."];
  const relay = { humanRelayPrefixes: ["[human]"] };
  const run = codex(dir, { source: "exec", originator: "codex_exec" }, texts, relay);
  assert.equal(run.prompts.length, 1);
  assert.equal(run.prompts[0].via, "human-relay");
  assert.deepEqual(run.topics, [texts[0]]);
  assert.equal(codex(dir, { source: "exec", originator: "codex_exec" }, texts).prompts.length, 0);
  assert.equal(codex(dir, { source: "exec", originator: "Claude Code" }, texts, relay).prompts.length, 0);
  assert.equal(codex(dir, { source: "exec", originator: "codex_exec", thread_source: "subagent" }, texts, relay).prompts.length, 0);
}));

test("config validates human relay prefixes and rejects overlap", () => withDir((dir) => {
  const file = path.join(dir, "config.json");
  const load = (config) => { fs.writeFileSync(file, JSON.stringify(config)); return loadConfig(file); };
  assert.deepEqual(load({ humanRelayPrefixes: ["[human]"] }).humanRelayPrefixes, ["[human]"]);
  assert.throws(() => load({ humanRelayPrefixes: [""] }), /humanRelayPrefixes must be an array of non-empty strings/);
  assert.throws(() => load({ humanRelayPrefixes: [" x"] }), /humanRelayPrefixes must not start with whitespace/);
  assert.throws(() => load({ relayPrefixes: ["[human"], humanRelayPrefixes: ["[human]"] }), /must not overlap/);
}));

test("scheduled tasks queued in an interactive session are machine work", () => withDir((dir) => {
  const enqueue = (minute, content) => ({ type: "queue-operation", operation: "enqueue", content, timestamp: at(minute) });
  const deliver = (minute, content, promptSource) => ({ type: "user", entrypoint: "cli", cwd, timestamp: at(minute), promptSource,
    ...(promptSource === "system" ? { isMeta: true, turnOrigin: "scheduled" } : {}), message: { role: "user", content } });
  const { events, prompts, topics, split } = claude(dir, [[
    enqueue(0, "Hourly check."), deliver(1, "Hourly check.", "system"),
    enqueue(5, "Also fix the title."), deliver(6, "Also fix the title.", "queued"),
    // The same text once scheduled and once typed settles in queue order.
    enqueue(8, "Hourly check."), enqueue(9, "Hourly check."), deliver(10, "Hourly check.", "system"), deliver(11, "Hourly check.", "queued"),
    enqueue(12, "Never delivered."),
  ]]);
  assert.equal(events.length, 9);
  assert.deepEqual(prompts.map((e) => new Date(e.ts).toISOString()), [at(5), at(9), at(12)]);
  assert.ok(prompts.every((e) => e.midTurn));
  assert.deepEqual(topics, ["Also fix the title.", "Hourly check.", "Never delivered."]);
  assert.equal(split.totalMinutes, 12);
}));

test("an enqueue without text takes sender and topic from its delivery", () => withDir((dir) => {
  const enqueue = (minute) => ({ type: "queue-operation", operation: "enqueue", timestamp: at(minute) });
  const deliver = (minute, content, fields) => ({ type: "user", entrypoint: "cli", cwd, timestamp: at(minute), message: { role: "user", content }, ...fields });
  const { events, prompts, topics } = claude(path.join(dir, "cli"), [[
    enqueue(0), deliver(1, "Hourly check.", { promptSource: "system", isMeta: true, turnOrigin: "scheduled" }),
    enqueue(2), deliver(3, "Fix the title.", { promptSource: "queued", origin: { kind: "human" } }),
    enqueue(4), { type: "attachment", timestamp: at(5), attachment: { type: "queued_command", prompt: "Fix the footer.", origin: { kind: "human" } } },
    enqueue(6), deliver(7, "[orch] Continue.", { promptSource: "queued", origin: { kind: "human" } }),
  ]], { relayPrefixes: ["[orch]"] });
  assert.equal(events.length, 8);
  assert.deepEqual(prompts.map((e) => new Date(e.ts).toISOString()), [at(2), at(4)]);
  assert.ok(prompts.every((e) => e.presence && e.midTurn));
  assert.equal(events.filter((e) => e.relayed).length, 1);
  assert.deepEqual(topics, ["Fix the title.", "Fix the footer.", "[orch] Continue."]);
  const t3 = claude(path.join(dir, "t3"), [[
    enqueue(0), deliver(0, THREAD, { promptSource: "sdk", entrypoint: "t3-code" }),
    enqueue(5), deliver(5, "Start the fixture.", { promptSource: "sdk", entrypoint: "t3-code" }),
  ]]);
  assert.equal(t3.prompts.length, 1);
  assert.equal(t3.prompts[0].midTurn, undefined);
  assert.deepEqual(t3.topics, ["Start the fixture."]);
}));

test("an attachment settles its own enqueue before a scheduled task with the same text", () => withDir((dir) => {
  const enqueue = (minute) => ({ type: "queue-operation", operation: "enqueue", content: "Continue.", timestamp: at(minute) });
  const { prompts, topics } = claude(dir, [[
    enqueue(0), { type: "attachment", timestamp: at(1), attachment: { type: "queued_command", prompt: "Continue.", origin: { kind: "human" } } },
    enqueue(5), { type: "user", entrypoint: "cli", cwd, timestamp: at(6), promptSource: "system", isMeta: true, message: { role: "user", content: "Continue." } },
  ]]);
  assert.deepEqual(prompts.map((e) => new Date(e.ts).toISOString()), [at(0)]);
  assert.deepEqual(topics, ["Continue."]);
}));

test("typed prompts stay human in a file that a headless run started", () => withDir((dir) => {
  const typed = { type: "user", promptSource: "typed", entrypoint: "cli", cwd, timestamp: at(5), message: { role: "user", content: "Fix the title." } };
  const { prompts, topics } = claude(dir, [[...claudeTurn("sdk-cli", 0, "Heartbeat."), typed]]);
  assert.equal(prompts.length, 1);
  assert.deepEqual(topics, ["Fix the title."]);
}));

test("the worklog settles queue order across the range start", () => withDir((dir) => {
  const enqueue = (minute) => ({ type: "queue-operation", operation: "enqueue", content: "Hourly check.", timestamp: at(minute) });
  const deliver = (minute, promptSource) => ({ type: "user", entrypoint: "cli", cwd, timestamp: at(minute), promptSource, message: { role: "user", content: "Hourly check." } });
  claude(dir, [[enqueue(0), enqueue(10), deliver(11, "system"), deliver(12, "queued")]]);
  const log = collectWorklog(path.join(dir, projectToHash(cwd)), Date.parse(at(5)), Infinity, "UTC");
  assert.deepEqual([...log.values()].flatMap((h) => h.prompts), ["Hourly check."]);
}));
