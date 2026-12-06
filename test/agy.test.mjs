import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectToHash } from "../dist/core.js";
import { scanAgySessions } from "../dist/sources/agy.js";

const require = createRequire(import.meta.url);
let DatabaseSync;
try { ({ DatabaseSync } = require("node:sqlite")); }
catch (error) { if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error; }
const sqlite = { skip: DatabaseSync ? false : "node:sqlite unavailable" };
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const start = Date.parse("2026-06-01T10:00:00Z");
const time = (minute) => start + minute * 60000;
const iso = (minute) => new Date(time(minute)).toISOString();
const reportRange = ["--timezone", "UTC", "--since", "2026-06-01", "--until", "2026-06-01"];

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}
const scalar = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const message = (field, value) => {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
};
const stamp = (field, ts) => message(field, Buffer.concat([
  scalar(1, Math.floor(ts / 1000)), scalar(2, (ts % 1000) * 1e6),
]));
const prompt = (ts, text) => ({
  type: 14, metadata: stamp(1, ts), payload: message(19, message(2, text)),
});
const work = (ts, type = 15, after = []) => ({
  type, metadata: Buffer.concat([stamp(1, ts), ...after.map(([field, ts]) => stamp(field, ts))]),
});
const tool = (ts, name, args) => ({
  type: 132, metadata: Buffer.concat([stamp(1, ts), message(4, Buffer.concat([
    message(1, "fixture-call"), message(2, name), message(3, JSON.stringify(args)),
  ]))]),
});

function fixture(callback) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ah-agy-"));
  const agyHome = path.join(home, "agy");
  const conversations = path.join(agyHome, "conversations");
  const claude = path.join(home, ".claude", "projects");
  const codex = path.join(home, "codex");
  const settings = path.join(home, "config.json");
  const cwd = path.join(home, "repo");
  fs.mkdirSync(conversations, { recursive: true });
  fs.mkdirSync(cwd);
  const write = (file, records) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const history = (records) => write(path.join(agyHome, "history.jsonl"), records);
  const entry = (timestamp, conversationId, workspace = cwd) =>
    ({ timestamp, conversationId, workspace, display: "Fixture history entry." });
  const handles = new Set();
  const open = (file) => {
    const db = new DatabaseSync(file);
    handles.add(db);
    return db;
  };
  const close = (db) => { db.close(); handles.delete(db); };
  const summary = open(path.join(agyHome, "conversation_summaries.db"));
  summary.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT,
      parent_conversation_id TEXT, nesting_depth INTEGER, last_user_input_step_index INTEGER)`);
  const conversation = (id, steps, {
    workspaces = [pathToFileURL(cwd).href], parent = "", depth = 0, lastInputIndex = 0, keepWal = false,
  } = {}) => {
    summary.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
      .run(id, JSON.stringify(workspaces), parent, depth, lastInputIndex);
    const file = path.join(conversations, id + ".db");
    const db = open(file);
    db.exec(`PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      PRAGMA wal_checkpoint(TRUNCATE)`);
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
    steps.forEach(({ type, metadata, payload }, i) => insert.run(i, type, 3, metadata, payload ?? Buffer.alloc(0)));
    if (!keepWal) close(db);
    return file;
  };
  const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8", env: {
      ...process.env, HOME: home, AGY_HOME: agyHome, CODEX_HOME: codex, PATH: home,
      XDG_CONFIG_HOME: path.join(home, "config"), ...env,
    },
  });
  try { callback({ home, agyHome, claude, codex, cwd, settings, conversation, history, entry, write, run }); }
  finally {
    for (const db of handles) db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("agy requires timestamp-matched history for presence and excludes relays and subagents", sqlite, () => {
  fixture(({ agyHome, cwd, conversation, history, entry, run }) => {
    const first = time(0) + 125;
    const other = path.join(cwd, "other");
    conversation("interactive", [
      prompt(first, "Start the fixture."),
      work(time(1), 15, [[6, time(2)], [7, time(3)], [8, time(4)], [32, time(0)]]),
      prompt(time(5), "  [relay] Continue the fixture."),
      prompt(time(6), "History too far away."),
      work(time(9), 101, [[32, time(10)]]),
    ], { workspaces: [pathToFileURL(cwd).href, pathToFileURL(other).href] });
    conversation("headless", [prompt(time(12), "Headless fixture."), work(time(13))], { lastInputIndex: -1 });
    conversation("nested-parent", [prompt(time(14), "Child with a parent.")], { parent: "interactive" });
    conversation("nested-depth", [prompt(time(15), "Child with a depth.")], { depth: 1 });
    history([
      entry(first + 5000, undefined),
      entry(time(5) - 5000, "interactive", other),
      entry(time(6) + 5001, "interactive"),
      entry(time(12), undefined, other),
      entry(time(12), "different-conversation"),
      entry(time(14), "nested-parent"),
      entry(time(15), "nested-depth"),
    ]);

    const sessions = scanAgySessions({ relayPrefixes: ["[relay]"] }, agyHome, cwd);
    const events = (id) => sessions.find((s) => s.session.name === "agy:" + id + ".db").session.events;
    assert.deepEqual(events("interactive"), [
      { ts: first, kind: "prompt", presence: true },
      { ts: time(1), kind: "work", presence: false },
      { ts: time(4), kind: "work", presence: false, reactionAnchor: true },
      { ts: time(5), kind: "work", presence: false, relayed: true },
      { ts: time(6), kind: "work", presence: false },
      { ts: time(9), kind: "work", presence: false },
      { ts: time(10), kind: "work", presence: false },
    ]);
    assert.deepEqual(scanAgySessions({}, agyHome, other), []);
    for (const id of ["headless", "nested-parent", "nested-depth"]) {
      assert.ok(events(id).every((event) => event.kind === "work" && !event.presence));
    }

    const args = ["--project", cwd, "--source", "agy", "--relay-prefix", "[relay]", ...reportRange];
    const report = json(run([...args, "--json"]));
    assert.equal(report.prompts, 1);
    assert.equal(report.relayedPrompts, 1);
    const worklog = json(run([...args, "--worklog-json"]));
    assert.deepEqual(worklog.hours.flatMap((hour) => hour.prompts), ["Start the fixture.", "[relay] Continue the fixture."]);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.unmatchedUserInputs, 2);
  });
});

test("agy counts queued history at the step's delivery time", sqlite, () => {
  fixture(({ agyHome, cwd, conversation, history, entry, run }) => {
    const typed = time(1);
    const delivered = typed + 79000;
    conversation("queued", [work(time(0)), prompt(delivered, "Queued fixture.")]);
    history([entry(typed, "queued")]);
    const [session] = scanAgySessions({}, agyHome, cwd);
    assert.deepEqual(session.session.events[1], { ts: delivered, kind: "prompt", presence: true });
    const worklog = json(run(["--project", cwd, "--source", "agy", ...reportRange, "--worklog-json"]));
    assert.deepEqual(worklog.hours.flatMap((hour) => hour.prompts), ["Queued fixture."]);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.unmatchedUserInputs, 0);
  });
});

test("agy assigns each history line to the earliest step only", sqlite, () => {
  fixture(({ agyHome, cwd, conversation, history, entry, run }) => {
    const first = time(0);
    const second = first + 2000;
    conversation("one-line", [prompt(second, "Headless fixture."), prompt(first, "Interactive fixture.")]);
    history([entry(first, undefined)]);
    const [session] = scanAgySessions({}, agyHome, cwd);
    assert.deepEqual(session.session.events, [
      { ts: first, kind: "prompt", presence: true },
      { ts: second, kind: "work", presence: false },
    ]);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.unmatchedUserInputs, 1);
  });
});

test("agy does not match slash command history to a headless step", sqlite, () => {
  fixture(({ agyHome, cwd, conversation, history, entry, run }) => {
    const typed = time(0);
    const delivered = typed + 2000;
    conversation("slash", [prompt(delivered, "Headless fixture.")], { lastInputIndex: -1 });
    history([{ ...entry(typed, "slash"), type: "slash_command" }]);
    const [session] = scanAgySessions({}, agyHome, cwd);
    assert.deepEqual(session.session.events, [{ ts: delivered, kind: "work", presence: false }]);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.unmatchedUserInputs, 1);
  });
});

test("agy does not match queue delays past 30 minutes or extend the ID-less window", sqlite, () => {
  fixture(({ agyHome, cwd, conversation, history, entry, run }) => {
    conversation("a-expired", [prompt(time(30) + 1, "Expired history.")]);
    conversation("b-boundary", [prompt(time(30), "History on the boundary.")]);
    conversation("c-workspace-only", [prompt(time(40) + 5001, "Workspace match too late.")]);
    history([entry(time(0), "a-expired"), entry(time(0), "b-boundary"), entry(time(40), undefined)]);
    const sessions = scanAgySessions({}, agyHome, cwd);
    assert.deepEqual(sessions.map(({ session }) => session.events[0].kind), ["work", "prompt", "work"]);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.unmatchedUserInputs, 2);
  });
});

test("agy canonicalizes an NFD URI for client assignment and falls back to history", sqlite, () => {
  fixture(({ cwd, history, entry, settings, conversation, run }) => {
    const project = path.join(cwd, "Caf\u00e9");
    fs.mkdirSync(project);
    const uri = pathToFileURL(project.normalize("NFD")).href;
    assert.match(uri, /%CC%81/);
    conversation("uri", [prompt(time(0), "Begin."), work(time(3)), prompt(time(6), "Review.")], { workspaces: [uri] });
    conversation("fallback", [prompt(time(2), "Fallback input.")], { workspaces: [] });
    conversation("no-workspace", [prompt(time(4), "Unassigned input.")], { workspaces: [] });
    history([
      entry(time(0), undefined, project),
      entry(time(2), "fallback", project.normalize("NFD")),
      entry(time(6), "uri", project),
    ]);
    fs.writeFileSync(settings, JSON.stringify({ clients: { "fixture-client": { projects: [project] } } }));

    const args = ["--source", "agy", ...reportRange, "--json"];
    const single = json(run(["--project", project, ...args]));
    assert.equal(single.sessions, 2);
    assert.equal(single.prompts, 3);
    const all = json(run(["--all-projects", ...args]));
    assert.deepEqual(all.projects.map((row) => row.project), [project]);
    const clients = json(run(["clients", "--config", settings, ...args]));
    assert.equal(clients.clients[0].name, "fixture-client");
    assert.ok(clients.clients[0].attentionHours > 0);
    assert.deepEqual(clients.clients[0].projects.map((row) => row.project), [project]);
    assert.deepEqual(clients.unassigned, []);
    const diagnostics = run(["doctor", "--json"]);
    const { sources: { agy } } = json(diagnostics);
    assert.equal(agy.exists, true);
    assert.equal(agy.sqliteAvailable, true);
    assert.equal(agy.conversations, 3);
    assert.equal(agy.missingWorkspace, 1);
    assert.equal(agy.unmatchedUserInputs, 1);
    assert.equal(agy.unreadableFiles, 0);
    assert.doesNotMatch(diagnostics.stdout, /Caf|Unassigned input|fixture-client|no-workspace/);
    const doctor = run(["doctor"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /agy: exists=true; 3 conversations; \d+ bytes; node:sqlite=available/);
    assert.match(doctor.stdout, /user-input steps without a history match=1; conversations without a workspace=1/);
  });
});

test("agy reads committed rows only present in the WAL and reports measured file edits", sqlite, () => {
  fixture(({ home, agyHome, cwd, entry, history, conversation, run }) => {
    const create = path.join(cwd, "first.txt");
    const edit = path.join(cwd, "second.txt");
    const file = conversation("wal", [
      prompt(time(0), "Create a file."),
      tool(time(2), "write_file", { Path: create }),
      tool(time(3), "edit_file", { Path: edit }),
      tool(time(4), "read_file", { Path: path.join(cwd, "not-an-edit.txt") }),
      tool(time(5), "write_file", { file_path: path.join(cwd, "unknown-shape.txt") }),
    ], { keepWal: true });
    history([entry(time(0), "wal")]);
    const detached = path.join(home, "detached.db");
    fs.copyFileSync(file, detached);
    const withoutWal = new DatabaseSync(detached, { readOnly: true });
    try { assert.equal(withoutWal.prepare("SELECT count(*) AS count FROM steps").get().count, 0); }
    finally { withoutWal.close(); }
    const walBytes = fs.statSync(file + "-wal").size;
    assert.ok(walBytes > 0);

    const args = ["--source", "agy", "--project", cwd, ...reportRange];
    const result = json(run([...args, "--json"]));
    assert.equal(result.events, 5);
    assert.equal(result.prompts, 1);
    const worklog = json(run([...args, "--worklog-json"]));
    assert.deepEqual(worklog.hours[0].prompts, ["Create a file."]);
    assert.deepEqual(worklog.hours[0].filesEdited, [create, edit]);
    const [session] = scanAgySessions({}, agyHome, cwd);
    assert.deepEqual(session.session.events.flatMap((event) => event.agentEdits ?? []), worklog.hours[0].filesEdited);
    assert.equal(json(run(["doctor", "--json"])).sources.agy.bytes, fs.statSync(file).size + walBytes);
    assert.equal(fs.statSync(file + "-wal").size, walBytes);
  });
});

test("auto merges agy, Claude and Codex overlap without double counting and sources isolate", sqlite, () => {
  fixture(({ cwd, claude, codex, history, entry, conversation, write, run }) => {
    conversation("agy-fixture", [prompt(time(0), "Prompt from agy."), work(time(6))]);
    history([entry(time(0), "agy-fixture")]);
    write(path.join(claude, projectToHash(cwd), "fixture.jsonl"), [
      { type: "user", timestamp: iso(0), cwd, promptSource: "typed", message: { content: "Prompt from Claude." } },
      { type: "assistant", timestamp: iso(6), cwd, message: { content: "Reply from Claude." } },
    ]);
    write(path.join(codex, "sessions", "fixture.jsonl"), [
      { type: "session_meta", timestamp: iso(0), payload: { id: "codex-fixture", cwd, source: "cli" } },
      { type: "response_item", timestamp: iso(0), payload: { type: "message", role: "user", content: "Prompt from Codex." } },
      { type: "response_item", timestamp: iso(6), payload: { type: "message", role: "assistant", content: "Reply from Codex." } },
    ]);
    const args = ["--project", cwd, ...reportRange];
    for (const [source, count, prompts] of [
      ["auto", 3, ["Prompt from Claude.", "Prompt from Codex.", "Prompt from agy."]],
      ["agy", 1, ["Prompt from agy."]],
      ["claude", 1, ["Prompt from Claude."]],
    ]) {
      const result = json(run([...args, "--source", source, "--json"]));
      assert.equal(result.sessions, count);
      assert.equal(result.prompts, count);
      assert.equal(result.totalHours, 0.1);
      const worklog = json(run([...args, "--source", source, "--worklog-json"]));
      assert.deepEqual(worklog.hours[0].prompts, prompts);
    }
    const all = json(run(["--all-projects", ...reportRange, "--json"]));
    assert.equal(all.projects.length, 1);
    assert.equal(all.totalHours, 0.1);
    assert.equal(all.projects[0].totalHours, 0.1);
    assert.equal(all.projects[0].events, 7);
  });
});

test("agy is skipped with one warning when node:sqlite is unavailable", sqlite, () => {
  fixture(({ home, conversation, run }) => {
    conversation("first", [work(time(0))]);
    conversation("second", [work(time(1))]);
    const script = path.join(home, "no-sqlite.cjs");
    fs.writeFileSync(script, `
      const Module = require("node:module");
      const load = Module._load;
      Module._load = function (id, ...args) {
        if (id === "node:sqlite") {
          throw Object.assign(new Error("Fixture: unavailable"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
        }
        return load.call(this, id, ...args);
      };
    `);
    const env = { NODE_OPTIONS: `--require=${script}` };
    const report = run(["--all-projects", "--source", "agy", "--json"], env);
    assert.equal(report.status, 0, report.stderr);
    assert.equal(report.stderr, "warning: agy conversations were skipped; reading them needs Node.js with node:sqlite enabled\n");
    assert.deepEqual(JSON.parse(report.stdout).projects, []);
    assert.deepEqual(json(run(["--all-projects", "--source", "claude", "--json"], env)).projects, []);
    const doctor = json(run(["doctor", "--json"], env));
    assert.equal(doctor.sources.agy.sqliteAvailable, false);
    assert.equal(doctor.sources.agy.conversations, 2);
    assert.equal(doctor.sources.agy.unmatchedUserInputs, null);
    assert.equal(doctor.warnings.filter((warning) => warning.includes("node:sqlite")).length, 1);
  });
});
