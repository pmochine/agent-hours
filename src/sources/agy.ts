/** Antigravity CLI source adapter. The live WAL is part of each conversation. */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isRelayedPrompt, type NamedSession, type SessionEvent, type TimelineLoadOptions } from "../core.js";
import { forEachJsonlRecord, unreadableFileCount } from "../jsonl.js";
import { normalizeEditedPath, parseArguments } from "../edits.js";
import { canonicalProjectPath } from "./codex.js";

export const AGY_HOME = process.env["AGY_HOME"] || path.join(os.homedir(), ".gemini", "antigravity-cli");

// Keep the Node 18 runtime and Node 20 types baseline. Load SQLite only on demand.
type Row = Record<string, unknown>;
interface Database {
  prepare(sql: string): { iterate?(): Iterable<Row>; all(): Row[] };
  close(): void;
}
type DatabaseConstructor = new (file: string, options: { readOnly: true }) => Database;
let sqlite: DatabaseConstructor | null | undefined;
export let agySqliteSkipped = false;
export const agyUnreadableFiles = new Set<string>();

function sqliteDatabase(): DatabaseConstructor | null {
  if (sqlite !== undefined) return sqlite;
  const emitWarning = process.emitWarning;
  // Node 22 emits this synchronously while requiring the built-in. Keep the
  // filter scoped to that call, and preserve every other warning.
  process.emitWarning = (...args: [string | Error, ...unknown[]]): void => {
    if (args[1] === "ExperimentalWarning" &&
        args[0] === "SQLite is an experimental feature and might change at any time") return;
    Reflect.apply(emitWarning, process, args);
  };
  try {
    const builtin = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync?: DatabaseConstructor };
    sqlite = builtin.DatabaseSync ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
    sqlite = null;
  } finally {
    process.emitWarning = emitWarning;
  }
  return sqlite;
}

function conversationFiles(home: string, unreadable: Set<string>): string[] {
  const dir = path.join(home, "conversations");
  try {
    // One file per conversation ID; SQLite reads its WAL, not a second session.
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".db"))
      .map((entry) => path.join(dir, entry.name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.add(dir);
    return [];
  }
}

function readDatabase(
  DatabaseSync: DatabaseConstructor,
  file: string,
  read: (db: Database) => void,
  unreadable: Set<string>,
): void {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { read(db); } finally { db.close(); }
  } catch {
    unreadable.add(file);
  }
}

function rows(db: Database, sql: string): Iterable<Row> {
  const statement = db.prepare(sql);
  // The initial experimental release of node:sqlite did not yet have iterate().
  return statement.iterate?.() ?? statement.all();
}

type Summary = { cwd: string | null; subagent: boolean };
type HistoryLine = { ts: number; windowMs: number; order: number };
type History = {
  byConversation: Map<string, HistoryLine[]>;
  firstWorkspace: Map<string, string>;
  byWorkspace: Map<string, HistoryLine[]>;
};
const HISTORY_EARLY_MS = 5000;
const HISTORY_QUEUED_MS = 30 * 60000;

function workspaceUri(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const uris: unknown = JSON.parse(value);
    const first: unknown = Array.isArray(uris) ? uris[0] : null;
    return typeof first === "string" && first.startsWith("file://")
      ? canonicalProjectPath(fileURLToPath(first)) : null;
  } catch { return null; }
}

function readSummaries(DatabaseSync: DatabaseConstructor, home: string, unreadable: Set<string>): Map<string, Summary> {
  const summaries = new Map<string, Summary>();
  const file = path.join(home, "conversation_summaries.db");
  if (fs.existsSync(file)) readDatabase(DatabaseSync, file, (db) => {
    for (const row of rows(db, "SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries")) {
      if (typeof row.conversation_id !== "string") continue;
      summaries.set(row.conversation_id, {
        cwd: workspaceUri(row.workspace_uris),
        subagent: (typeof row.parent_conversation_id === "string" && row.parent_conversation_id.length > 0) ||
          (typeof row.nesting_depth === "number" && row.nesting_depth > 0),
      });
    }
  }, unreadable);
  return summaries;
}

function readHistory(home: string): History {
  const history: History = { byConversation: new Map(), firstWorkspace: new Map(), byWorkspace: new Map() };
  const file = path.join(home, "history.jsonl");
  let order = 0;
  if (fs.existsSync(file)) forEachJsonlRecord(file, (record) => {
    const { timestamp, workspace, conversationId } = record;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return;
    const rawWorkspace = typeof workspace === "string" && path.isAbsolute(workspace) ? workspace : null;
    const id = typeof conversationId === "string" && conversationId ? conversationId : null;
    if (!id && !rawWorkspace) return;
    if (id && rawWorkspace && !history.firstWorkspace.has(id)) {
      history.firstWorkspace.set(id, canonicalProjectPath(rawWorkspace));
    }
    if (record.type === "slash_command") return;
    const index = id ? history.byConversation : history.byWorkspace;
    const key = id ?? canonicalProjectPath(rawWorkspace!);
    const lines = index.get(key) ?? [];
    lines.push({ ts: timestamp, windowMs: id ? HISTORY_QUEUED_MS : HISTORY_EARLY_MS, order: order++ });
    index.set(key, lines);
  });
  return history;
}

/** Each line claims the earliest eligible unassigned input in this conversation. */
function matchHistory<T extends { ts: number }>(history: History, id: string, cwd: string | null, inputs: T[]): Set<T> {
  const lines = [...(history.byConversation.get(id) ?? []), ...(cwd === null ? [] : history.byWorkspace.get(cwd) ?? [])]
    .sort((a, b) => a.ts - b.ts || a.order - b.order);
  const steps = [...inputs].sort((a, b) => a.ts - b.ts);
  const matched = new Set<T>();
  let next = 0;
  for (const line of lines) {
    // Future lines have the same or a later lower bound. Earlier steps
    // can never match, but a step beyond this line's upper bound may.
    while (next < steps.length && steps[next].ts < line.ts - HISTORY_EARLY_MS) next++;
    if (next === steps.length) break;
    if (steps[next].ts <= line.ts + line.windowMs) matched.add(steps[next++]);
  }
  return matched;
}

type Fields = Map<number, number | Uint8Array>;

/** Read the scalar and message fields used by the measured protobuf schema. */
function protobuf(bytes: unknown): Fields | null {
  if (!(bytes instanceof Uint8Array)) return null;
  const fields: Fields = new Map();
  let pos = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 70 && pos < bytes.length; shift += 7) {
      const byte = bytes[pos++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    return NaN;
  };
  while (pos < bytes.length) {
    const tag = varint();
    if (!(tag >= 8 && tag <= 0xffffffff)) return null;
    const wire = tag & 7;
    const field = tag >>> 3;
    if (wire === 0) {
      const value = varint();
      if (Number.isNaN(value)) return null;
      fields.set(field, value);
    } else if (wire === 2) {
      const size = varint();
      if (!(size <= bytes.length - pos)) return null;
      fields.set(field, bytes.subarray(pos, pos + size));
      pos += size;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > bytes.length) return null;
    } else return null;
  }
  return fields;
}

function timestamp(bytes: unknown): number | null {
  const fields = protobuf(bytes);
  if (!fields) return null;
  const seconds = fields.get(1);
  const nanos = fields.get(2) ?? 0;
  if (typeof seconds !== "number" || seconds > 8.64e12 ||
      typeof nanos !== "number" || nanos >= 1e9) return null;
  return seconds * 1000 + nanos / 1e6;
}

function stringField(fields: Fields | null, field: number): string | null {
  const value = fields?.get(field);
  return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : null;
}

function editedFile(meta: Fields, cwd: string): string | null {
  const call = protobuf(meta.get(4));
  const name = stringField(call, 2);
  if (name !== "write_file" && name !== "edit_file") return null;
  const file = parseArguments(stringField(call, 3))?.["Path"];
  return typeof file === "string" && file ? normalizeEditedPath(file, cwd) : null;
}

export interface ScannedAgySession {
  cwd: string;
  session: NamedSession;
  prompts: { ts: number; text: string }[];
}

/** Load the same complete timelines for reports and worklogs, without caching WAL reads. */
export function scanAgySessions(
  options: TimelineLoadOptions & { collectPrompts?: boolean } = {},
  home = AGY_HOME,
  projectPath?: string,
  includeDescendants = true,
): ScannedAgySession[] {
  const files = conversationFiles(home, agyUnreadableFiles);
  if (!files.length) return [];
  const DatabaseSync = sqliteDatabase();
  if (!DatabaseSync) {
    agySqliteSkipped = true;
    return [];
  }
  const summaries = readSummaries(DatabaseSync, home, agyUnreadableFiles);
  const history = readHistory(home);
  const project = projectPath === undefined ? undefined : canonicalProjectPath(projectPath);
  const prefix = project?.endsWith(path.sep) ? project : `${project ?? ""}${path.sep}`;
  const scanned: ScannedAgySession[] = [];
  for (const file of files) {
    const id = path.basename(file, ".db");
    const summary = summaries.get(id);
    const cwd = summary?.cwd ?? history.firstWorkspace.get(id);
    if (!cwd || (project !== undefined && cwd !== project && !(includeDescendants && cwd.startsWith(prefix)))) continue;
    const events: SessionEvent[] = [];
    const prompts: ScannedAgySession["prompts"] = [];
    const inputs: { ts: number; event: SessionEvent; payload: unknown }[] = [];
    readDatabase(DatabaseSync, file, (db) => {
      for (const row of rows(db, "SELECT step_type, metadata, CASE WHEN step_type = 14 THEN step_payload END AS step_payload FROM steps ORDER BY idx")) {
        const meta = protobuf(row.metadata);
        const ts = timestamp(meta?.get(1));
        if (!meta || ts === null) continue;
        const end = Math.max(ts, ...[6, 7, 8, 32].map((field) => timestamp(meta.get(field)) ?? ts));
        const edit = row.step_type === 132 ? editedFile(meta, cwd) : null;
        const reactionAnchor = row.step_type === 15;
        const event: SessionEvent = {
          ts, kind: "work", presence: false,
          ...(reactionAnchor && end === ts ? { reactionAnchor: true } : {}),
          ...(edit ? { agentEdits: [edit] } : {}),
        };
        events.push(event);
        if (row.step_type === 14 && !summary?.subagent) inputs.push({ ts, event, payload: row.step_payload });
        if (end > ts) {
          events.push({ ts: end, kind: "work", presence: false, ...(reactionAnchor ? { reactionAnchor: true } : {}) });
        }
      }
    }, agyUnreadableFiles);
    if (!events.length) continue;
    const matched = matchHistory(history, id, cwd, inputs);
    for (const input of inputs) {
      if (!matched.has(input)) continue;
      const { ts, event, payload } = input;
      const text = stringField(protobuf(protobuf(payload)?.get(19)), 2);
      if (text !== null && isRelayedPrompt(text, options.relayPrefixes ?? [])) {
        event.relayed = true;
      } else {
        event.kind = "prompt";
        event.presence = true;
      }
      // Like Codex, the worklog keeps matched text even for relays.
      if (options.collectPrompts && text !== null) prompts.push({ ts, text });
    }
    events.sort((a, b) => a.ts - b.ts);
    scanned.push({ cwd, session: { name: `agy:${path.basename(file)}`, events }, prompts });
  }
  return scanned;
}

/** Inventory and count input mismatches without reading step payloads. */
export function collectAgyDoctor(home = AGY_HOME) {
  const unreadable = new Set<string>();
  const files = conversationFiles(home, unreadable);
  const DatabaseSync = sqliteDatabase();
  let bytes = 0;
  for (const file of files) {
    try {
      bytes += fs.statSync(file).size;
      bytes += fs.statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    } catch { unreadable.add(file); }
  }
  let missingWorkspace = null;
  let unmatchedUserInputs = null;
  const unreadableBefore = unreadableFileCount;
  if (DatabaseSync) {
    missingWorkspace = 0;
    unmatchedUserInputs = 0;
    if (files.length) {
      const summaries = readSummaries(DatabaseSync, home, unreadable);
      const history = readHistory(home);
      for (const file of files) {
        const id = path.basename(file, ".db");
        const cwd = summaries.get(id)?.cwd ?? history.firstWorkspace.get(id) ?? null;
        if (!cwd) missingWorkspace++;
        unmatchedUserInputs += countUnmatchedInputs(DatabaseSync, file, history, id, cwd, unreadable);
      }
    }
  }
  return {
    exists: fs.existsSync(home), conversations: files.length, bytes, sqliteAvailable: DatabaseSync !== null,
    missingWorkspace, unmatchedUserInputs, unreadableFiles: unreadable.size + unreadableFileCount - unreadableBefore,
  };
}

function countUnmatchedInputs(
  DatabaseSync: DatabaseConstructor, file: string, history: History, id: string, cwd: string | null, unreadable: Set<string>,
): number {
  let count = 0;
  const inputs: { ts: number }[] = [];
  readDatabase(DatabaseSync, file, (db) => {
    for (const row of rows(db, "SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx")) {
      count++;
      const ts = timestamp(protobuf(row.metadata)?.get(1));
      if (ts !== null) inputs.push({ ts });
    }
  }, unreadable);
  return count - matchHistory(history, id, cwd, inputs).size;
}
