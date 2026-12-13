/**
 * tele-task — the long-task protocol. A task is a PRD, an estimate and a checklist.json whose
 * items are booleans: they start `completed: false`, and the agent finishes one by writing
 * `completed: true`. Every completion, and every interval the agent itself chose, demands an
 * owner ack. While an ack is owed, tele-task-gate.ts blocks the agent's tools exactly the way
 * the owner-message tele lock does — different warning text, same teeth.
 *
 * Roles:
 *   tele-task serve   MCP server (tools tele_task_*)
 *   tele-task tick    one scheduler pass: arm the ack for every due task and wake the agent
 *   tele-task status  print this session's task
 *
 * State is per SESSION, never per machine (all agents share one HOME and one server):
 *   ~/.local/state/opencode/sessions/<sid>/tele-task/checklist.json
 *   ~/.local/state/opencode/sessions/<sid>/tele-task/ack-due.json   non-empty == ack owed
 *   ~/.local/state/opencode/sessions/<sid>/tele-task/tele-task.log
 *
 * Wakes go through wake-condom, which budget-checks the text and resolves the pinned session on
 * every send. Without wake-condom the checklist still works; the ack demand cannot be delivered,
 * and that is reported instead of faked.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Item = {
  id: string;
  title: string;
  completed: boolean;
  estimate_minutes?: number;
  started_ts?: number;
  completed_ts?: number;
  note?: string;
};

type Ack = { ts: number; reason: string; item?: string; text?: string };

type Task = {
  version: 2;
  session: string;
  title: string;
  prd: string;
  estimate_minutes: number;
  /** Chosen by the agent, never by a table in here. */
  ack_every_minutes: number;
  created_ts: number;
  status: "active" | "done";
  items: Item[];
  acked_items: string[];
  acks: Ack[];
  last_ack_ts: number;
  nudges: number;
  last_nudge_ts?: number;
  finished_ts?: number;
  summary?: string;
  /** The naming policy the owner demands for every file an agent writes. */
  file_convention: string;
};

type AckDue = { since: number; reason: string; item?: string; index?: number; total?: number };

/** One justification for one change to the plan. The owner asked for these explicitly. */
type Edit = {
  ts: number;
  at: string;
  kind: "prd" | "title" | "estimate" | "cadence" | "add_item" | "remove_item" | "retitle_item";
  target: string;
  reason: string;
  before?: string;
  after?: string;
};

const SESSIONS_ROOT = process.env.TELE_SESSIONS_DIR || join(homedir(), ".local/state/opencode/sessions");
const WAKE_CONDOM = process.env.WAKE_CONDOM_BIN || join(homedir(), ".local/bin/wake-condom");
const QUIET_START = 150; // 02:30
const QUIET_END = 630; // 10:30
const FILE_CONVENTION = "<YYYYMMDDTHHMMSS>-<20-digit id>-<slug>.<ext>";

function sessionId(): string {
  for (const key of ["TELE_TASK_SESSION", "OC2_SESSION", "OPENCODE_SESSION_ID", "OPENCODE_SESSION"]) {
    const value = process.env[key];
    if (value && /^ses/.test(value)) return value;
  }
  let dir = resolve(process.env.AGENT_DIR || process.cwd());
  while (dir !== "/" && dir) {
    for (const rel of ["state/session_id", "state/attach_session"]) {
      const file = join(dir, rel);
      if (existsSync(file)) {
        const value = readFileSync(file, "utf8").trim();
        if (/^ses/.test(value)) return value;
      }
    }
    dir = dirname(dir);
  }
  const pin = process.env.TELE_PRIMARY_PIN || join(homedir(), ".local/state/opencode/openbot_session");
  if (existsSync(pin)) {
    const value = readFileSync(pin, "utf8").trim();
    if (/^ses/.test(value)) return value;
  }
  throw new Error("tele-task: no session id (set TELE_TASK_SESSION or run from an agent workspace)");
}

function taskDir(sid: string): string {
  const dir = join(SESSIONS_ROOT, sid, "tele-task");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const taskPath = (sid: string) => join(taskDir(sid), "checklist.json");
const duePath = (sid: string) => join(taskDir(sid), "ack-due.json");
const logPath = (sid: string) => join(taskDir(sid), "tele-task.log");

function log(sid: string, line: string): void {
  try {
    appendFileSync(logPath(sid), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never break the protocol.
  }
}

function loadTask(sid: string): Task | null {
  try {
    return JSON.parse(readFileSync(taskPath(sid), "utf8")) as Task;
  } catch {
    return null;
  }
}

function saveTask(sid: string, task: Task): void {
  const file = taskPath(sid);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(task, null, 2) + "\n");
  renameSync(temp, file);
}

/** An empty file means "no ack owed". tele-task-gate.ts reads exactly this. */
function loadDue(sid: string): AckDue | null {
  try {
    const raw = readFileSync(duePath(sid), "utf8").trim();
    if (!raw) return null;
    return JSON.parse(raw) as AckDue;
  } catch {
    return null;
  }
}

function writeDue(sid: string, due: AckDue | null): void {
  const file = duePath(sid);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, due ? JSON.stringify(due, null, 2) + "\n" : "");
  renameSync(temp, file);
}

const editsPath = (sid: string) => join(taskDir(sid), "edits.json");

function loadEdits(sid: string): Edit[] {
  try {
    const raw = readFileSync(editsPath(sid), "utf8").trim();
    if (!raw) return [];
    return JSON.parse(raw) as Edit[];
  } catch {
    return [];
  }
}

function logEdit(sid: string, edit: Omit<Edit, "ts" | "at">): Edit {
  const full: Edit = { ts: Date.now() / 1000, at: new Date().toISOString(), ...edit };
  const all = loadEdits(sid);
  all.push(full);
  const file = editsPath(sid);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(all, null, 2) + "\n");
  renameSync(temp, file);
  log(sid, `edit ${full.kind} ${full.target}: ${full.reason.slice(0, 120)}`);
  return full;
}

/**
 * Owner (2026-12-13): a session can die and come back with a new id, and then nobody is looking at
 * its old task. tele_task_list says which tasks belong to a session that no longer exists, and how
 * long they have been silent, so a stalled task is a fact instead of a guess.
 */
function liveSessionIds(): Set<string> {
  const out = new Set<string>();
  const roots = (process.env.TELE_TASK_WORKSPACES || `${homedir()}/Roni_workspace`).split(",");
  const pins = ["state/session_id", "state/attach_session"];
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root.trim(), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      for (const rel of pins) {
        try {
          const sid = readFileSync(`${root.trim()}/${entry.name}/${rel}`, "utf8").trim().split("\n")[0].trim();
          if (/^ses/.test(sid)) {
            out.add(sid);
            break;
          }
        } catch {
          // not every directory is an agent
        }
      }
    }
  }
  try {
    const primary = readFileSync(join(homedir(), ".local/state/opencode/openbot_session"), "utf8").trim();
    if (/^ses/.test(primary)) out.add(primary);
  } catch {
    // no primary pin
  }
  return out;
}

function lastActivity(task: Task): number {
  const stamps = [task.created_ts, task.last_ack_ts, ...task.acks.map((a) => a.ts)];
  for (const item of task.items) {
    if (item.completed_ts) stamps.push(item.completed_ts);
    if (item.started_ts) stamps.push(item.started_ts);
  }
  return Math.max(...stamps.filter((n) => typeof n === "number" && n > 0));
}

function nextAckDue(task: Task): number {
  return (task.last_ack_ts || task.created_ts) + task.ack_every_minutes * 60;
}

function progress(task: Task) {
  const total = task.items.length;
  const done = task.items.filter((i) => i.completed).length;
  const next = task.items.find((i) => !i.completed) || null;
  const elapsed = Math.round((Date.now() / 1000 - task.created_ts) / 60);
  const planned = task.items.filter((i) => i.completed).reduce((sum, i) => sum + (i.estimate_minutes || 0), 0);
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0, next, elapsed, drift: elapsed - planned };
}

function ackLine(task: Task, reason: string): string {
  const p = progress(task);
  const next = p.next ? p.next.title : "finish the task";
  return `${p.done}/${p.total} (${p.percent}%) ${reason}; next: ${next}; ~${p.elapsed}m in, ETA ${Math.max(0, task.estimate_minutes - p.elapsed)}m left`;
}

/** The wake is what the agent reads, so it names the task, the item and both calls. */
function wakeText(task: Task, due: AckDue): string {
  const p = progress(task);
  const head = due.item
    ? `checklist item ${due.index}/${due.total} done: ${due.item}`
    : `${p.elapsed} min into "${task.title}"`;
  return (
    `TELE-TASK: ${head} - ACK THE OWNER NOW (one line via tele), then tele_task_ack. ` +
    `${p.done}/${p.total} done, next: ${p.next ? p.next.title : "finish"}. Tools stay locked until the ack.`
  );
}

function inQuietHours(): boolean {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes < QUIET_START || minutes >= QUIET_END) return false;
  try {
    const override = JSON.parse(readFileSync(join(homedir(), ".local/state/opencode/peak-override.json"), "utf8"));
    if (override && Number(override.until) > Date.now() / 1000) return false;
  } catch {
    // No override file is the normal case.
  }
  return true;
}

function sendWake(sid: string, text: string): { ok: boolean; detail: string } {
  if (!existsSync(WAKE_CONDOM)) return { ok: false, detail: "wake-condom is not installed" };
  if (inQuietHours()) return { ok: false, detail: "quiet hours 02:30-10:30 (not sent)" };
  try {
    const out = execFileSync(WAKE_CONDOM, ["send", "--message", text, "--session", sid], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, AUTOMATED: "1" },
    });
    const parsed = JSON.parse(out.trim() || "{}") as { ok?: boolean; reason?: string };
    if (parsed.ok === false) return { ok: false, detail: `wake-condom refused: ${parsed.reason || "unknown"}` };
    return { ok: true, detail: out.trim().slice(0, 300) };
  } catch (error) {
    return { ok: false, detail: (error as Error).message.slice(0, 300) };
  }
}

function armAck(sid: string, task: Task, reason: string, item?: Item): { text: string; sent: string; due: AckDue } {
  const index = item ? task.items.findIndex((i) => i.id === item.id) + 1 : undefined;
  const due: AckDue = { since: Date.now() / 1000, reason, item: item?.title, index, total: task.items.length };
  writeDue(sid, due);
  const text = ackLine(task, reason);
  const sent = sendWake(sid, wakeText(task, due));
  log(sid, `ack owed: ${reason} wake=${sent.ok ? "sent" : sent.detail}`);
  return { text, sent: sent.ok ? "wake sent" : sent.detail, due };
}

function reply(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}

function failure(message: string) {
  return { content: [{ type: "text", text: `error: ${message}` }], isError: true };
}

/** Accepts `completed: true` (owner's rule), or status:"done" from an older habit. */
function completedFlag(raw: Record<string, unknown>, fallback: boolean): boolean {
  if (typeof raw.completed === "boolean") return raw.completed;
  if (typeof raw.done === "boolean") return raw.done;
  if (raw.status === "done") return true;
  if (raw.status === "pending") return false;
  return fallback;
}

function handleTool(name: string, args: Record<string, unknown>) {
  const sid = sessionId();
  switch (name) {
    case "tele_task_start": {
      const title = String(args.title || "").trim();
      if (!title) return failure("title is required");
      const itemsIn = Array.isArray(args.items) ? (args.items as Array<Record<string, unknown>>) : [];
      if (!itemsIn.length) return failure("items is required: at least one checklist entry");
      const estimate = Number(args.estimate_minutes || 0) || Math.max(10, itemsIn.length * 15);
      const ackEvery = Number(args.ack_every_minutes || args.cadence_minutes || 0) || 20;
      const items: Item[] = itemsIn.map((raw, index) => {
        const item: Item = {
          id: String(raw.id || `i${index + 1}`),
          title: String(raw.title || `item ${index + 1}`),
          completed: completedFlag(raw, false),
        };
        const est = Number(raw.estimate_minutes || 0);
        if (est > 0) item.estimate_minutes = est;
        if (raw.status === "in_progress") item.started_ts = Date.now() / 1000;
        return item;
      });
      const task: Task = {
        version: 2,
        session: sid,
        title,
        prd: String(args.prd || ""),
        estimate_minutes: estimate,
        ack_every_minutes: ackEvery,
        created_ts: Date.now() / 1000,
        status: "active",
        items,
        acked_items: items.filter((i) => i.completed).map((i) => i.id),
        acks: [],
        last_ack_ts: Date.now() / 1000,
        nudges: 0,
        file_convention: FILE_CONVENTION,
      };
      saveTask(sid, task);
      writeDue(sid, null);
      log(sid, `start "${title}" items=${items.length} est=${estimate}m ack_every=${ackEvery}m`);
      return reply({
        ok: true,
        path: taskPath(sid),
        ack_every_minutes: ackEvery,
        next_ack_in_minutes: ackEvery,
        checklist_rule: "items start completed:false; finish one by writing completed:true in checklist.json",
        file_convention: FILE_CONVENTION,
        ack_now: `ack the owner once: started "${title}", ${items.length} items, ~${estimate} min`,
      });
    }

    case "tele_task_item": {
      const task = loadTask(sid);
      if (!task) return failure("no active task; call tele_task_start first");
      const id = String(args.id || args.item || "");
      const item = task.items.find((i) => i.id === id || i.title === id);
      if (!item) return failure(`unknown item: ${id}`);
      const wasCompleted = item.completed;
      item.completed = completedFlag(args, !item.completed);
      if (args.note) item.note = String(args.note);
      if (item.completed && !item.started_ts) item.started_ts = Date.now() / 1000;
      if (item.completed && !wasCompleted) item.completed_ts = Date.now() / 1000;
      if (!item.completed) {
        item.completed_ts = undefined;
        task.acked_items = task.acked_items.filter((x) => x !== item.id);
      }
      saveTask(sid, task);
      const index = task.items.findIndex((x) => x.id === item.id) + 1;
      const armed = item.completed && !wasCompleted
        ? armAck(sid, task, `item ${index}/${task.items.length} done`, item)
        : null;
      const p = progress(task);
      log(sid, `item ${item.id} completed=${item.completed}`);
      return reply({
        ok: true,
        item: { id: item.id, completed: item.completed },
        progress: `${p.done}/${p.total}`,
        ack: armed
          ? { required: true, line: armed.text, wake: armed.sent, clear_with: "tele_task_ack" }
          : { required: Boolean(loadDue(sid)) },
        next: p.next ? p.next.id : null,
      });
    }

    case "tele_task_status": {
      const task = loadTask(sid);
      if (!task) return reply({ ok: true, task: null });
      const p = progress(task);
      const due = loadDue(sid);
      return reply({
        ok: true,
        title: task.title,
        status: task.status,
        done: p.done,
        total: p.total,
        percent: p.percent,
        elapsed_minutes: p.elapsed,
        estimate_minutes: task.estimate_minutes,
        eta_minutes: Math.max(0, task.estimate_minutes - p.elapsed),
        drift_minutes: p.drift,
        ack_every_minutes: task.ack_every_minutes,
        next_ack_in_minutes: Math.max(0, Math.round((nextAckDue(task) - Date.now() / 1000) / 60)),
        ack_owed: Boolean(due),
        ack_line: due ? ackLine(task, due.reason) : null,
        next_item: p.next ? { id: p.next.id, title: p.next.title } : null,
        checklist_path: taskPath(sid),
        edits_path: editsPath(sid),
        edits: loadEdits(sid).length,
        file_convention: task.file_convention,
        items: task.items.map((i) => ({ id: i.id, title: i.title, completed: i.completed })),
      });
    }

    case "tele_task_edit": {
      const task = loadTask(sid);
      if (!task) return failure("no active task; call tele_task_start first");
      const reason = String(args.reason || "").trim();
      if (!reason) return failure("reason is required: every edit is logged in edits.json with its justification");
      const changes: Edit[] = [];

      if (typeof args.prd === "string") {
        const after = String(args.prd);
        if (after !== task.prd) {
          changes.push(logEdit(sid, { kind: "prd", target: "prd", reason, before: task.prd.slice(0, 400), after: after.slice(0, 400) }));
          task.prd = after;
        }
      }
      if (typeof args.title === "string" && args.title.trim() && args.title.trim() !== task.title) {
        const after = args.title.trim();
        changes.push(logEdit(sid, { kind: "title", target: "title", reason, before: task.title, after }));
        task.title = after;
      }
      if (args.estimate_minutes !== undefined) {
        const after = Number(args.estimate_minutes);
        if (after > 0 && after !== task.estimate_minutes) {
          changes.push(
            logEdit(sid, {
              kind: "estimate",
              target: "estimate_minutes",
              reason,
              before: String(task.estimate_minutes),
              after: String(after),
            }),
          );
          task.estimate_minutes = after;
        }
      }
      if (args.ack_every_minutes !== undefined) {
        const after = Number(args.ack_every_minutes);
        if (after > 0 && after !== task.ack_every_minutes) {
          changes.push(
            logEdit(sid, {
              kind: "cadence",
              target: "ack_every_minutes",
              reason,
              before: String(task.ack_every_minutes),
              after: String(after),
            }),
          );
          task.ack_every_minutes = after;
        }
      }

      const addItems = Array.isArray(args.add_items) ? (args.add_items as Array<Record<string, unknown>>) : [];
      for (const raw of addItems) {
        const title = String(raw.title || "").trim();
        if (!title) continue;
        const id = String(raw.id || `i${task.items.length + 1}`).trim() || `i${task.items.length + 1}`;
        if (task.items.some((i) => i.id === id)) {
          changes.push(logEdit(sid, { kind: "add_item", target: id, reason, after: `skipped: id already exists (${title})` }));
          continue;
        }
        const item: Item = { id, title, completed: completedFlag(raw, false) };
        const est = Number(raw.estimate_minutes || 0);
        if (est > 0) item.estimate_minutes = est;
        if (item.completed) item.completed_ts = Date.now() / 1000;
        task.items.push(item);
        changes.push(logEdit(sid, { kind: "add_item", target: id, reason, after: title }));
      }

      const removeIds = Array.isArray(args.remove_items) ? (args.remove_items as unknown[]).map(String) : [];
      for (const id of removeIds) {
        const index = task.items.findIndex((i) => i.id === id || i.title === id);
        if (index < 0) continue;
        const [gone] = task.items.splice(index, 1);
        task.acked_items = task.acked_items.filter((x) => x !== gone.id);
        changes.push(
          logEdit(sid, { kind: "remove_item", target: gone.id, reason, before: `${gone.title}${gone.completed ? " (completed)" : ""}` }),
        );
      }

      const retitle = Array.isArray(args.update_items) ? (args.update_items as Array<Record<string, unknown>>) : [];
      for (const raw of retitle) {
        const id = String(raw.id || "");
        const item = task.items.find((i) => i.id === id || i.title === id);
        if (!item) continue;
        if (typeof raw.title === "string" && raw.title.trim() && raw.title.trim() !== item.title) {
          const after = raw.title.trim();
          changes.push(logEdit(sid, { kind: "retitle_item", target: item.id, reason, before: item.title, after }));
          item.title = after;
        }
        if (raw.estimate_minutes !== undefined) item.estimate_minutes = Number(raw.estimate_minutes) || undefined;
      }

      if (!changes.length) return failure("nothing changed: no argument differed from the current task");

      saveTask(sid, task);
      const p = progress(task);
      return reply({
        ok: true,
        changed: changes.map((c) => ({ kind: c.kind, target: c.target })),
        edits_logged: loadEdits(sid).length,
        edits_path: editsPath(sid),
        progress: `${p.done}/${p.total}`,
        checklist_path: taskPath(sid),
      });
    }

    case "tele_task_ack": {
      const task = loadTask(sid);
      if (!task) return failure("no active task");
      const due = loadDue(sid);
      task.last_ack_ts = Date.now() / 1000;
      task.acks.push({
        ts: task.last_ack_ts,
        reason: due?.reason || "manual",
        item: due?.item,
        text: args.message ? String(args.message) : undefined,
      });
      task.acked_items = task.items.filter((i) => i.completed).map((i) => i.id);
      task.nudges = 0;
      task.last_nudge_ts = undefined;
      saveTask(sid, task);
      writeDue(sid, null);
      log(sid, `acked: ${due?.reason || "manual"}`);
      return reply({ ok: true, next_ack_in_minutes: task.ack_every_minutes, acks: task.acks.length, lock: "cleared" });
    }

    case "tele_task_finish": {
      const task = loadTask(sid);
      if (!task) return failure("no active task");
      task.status = "done";
      task.finished_ts = Date.now() / 1000;
      task.summary = String(args.summary || "");
      saveTask(sid, task);
      writeDue(sid, null);
      const archive = archiveTask(task);
      log(sid, `finished: ${task.summary.slice(0, 120)} archive=${archive}`);
      const p = progress(task);
      return reply({
        ok: true,
        done: p.done,
        total: p.total,
        elapsed_minutes: p.elapsed,
        estimate_minutes: task.estimate_minutes,
        drift_minutes: p.drift,
        archive,
        ack_now:
          `final ack: "${task.title}" finished, ${p.done}/${p.total} items, ` +
          `${p.elapsed}m vs ${task.estimate_minutes}m estimate`,
      });
    }

    case "tele_task_list": {
      const allowed = (process.env.TELE_TASK_AGENTS || "frank,gideon,felicity").split(",").map((x) => x.trim());
      const live = liveSessionIds();
      const tasks: Array<Record<string, unknown>> = [];
      const stalledMinutes = Number(process.env.TELE_TASK_STALE_MINUTES || 90);
      if (existsSync(SESSIONS_ROOT)) {
        for (const entry of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.indexOf("ses") !== 0) continue;
          const other = loadTask(entry.name);
          if (!other || other.status !== "active") continue;
          const p = progress(other);
          const idle = Math.max(0, Math.round((Date.now() / 1000 - lastActivity(other)) / 60));
          tasks.push({
            session: entry.name,
            title: other.title,
            progress: `${p.done}/${p.total}`,
            ack_owed: Boolean(loadDue(entry.name)),
            idle_minutes: idle,
            last_activity: new Date(lastActivity(other) * 1000).toISOString(),
            session_alive: live.has(entry.name),
            orphaned: !live.has(entry.name),
            stalled: !live.has(entry.name) || idle >= stalledMinutes,
            next_item: p.next ? p.next.id : null,
            checklist_path: taskPath(entry.name),
          });
        }
      }
      tasks.sort((a, b) => Number(b.stalled) - Number(a.stalled) || Number(b.idle_minutes) - Number(a.idle_minutes));
      const stalled = tasks.filter((t) => t.stalled);
      return reply({
        ok: true,
        protocol_agents: allowed,
        stale_after_minutes: stalledMinutes,
        active: tasks.length,
        stalled: stalled.length,
        tasks,
        hint: stalled.length
          ? "a stalled task belongs to a dead or silent session: resume it, close it with tele_task_finish, or start a fresh task in the new session"
          : null,
      });
    }

    default:
      return failure(`unknown tool: ${name}`);
  }
}

/** Timestamp + 20-digit id + slug, the owner's rule for every file an agent writes. */
function stampedName(task: Task, ext: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let id = "";
  for (let i = 0; i < 20; i++) id += String(Math.floor(Math.random() * 10));
  const slug =
    task.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "task";
  return `${stamp}-${id}-${slug}.${ext}`;
}

function archiveTask(task: Task): string {
  const lines: string[] = [];
  lines.push(`# ${task.title}`);
  lines.push("");
  lines.push(
    `session: ${task.session}  started: ${new Date(task.created_ts * 1000).toISOString()}` +
      `  estimate: ${task.estimate_minutes}m  ack_every: ${task.ack_every_minutes}m`,
  );
  lines.push("");
  lines.push("## PRD");
  lines.push("");
  lines.push(task.prd || "(none given)");
  lines.push("");
  lines.push("## Items");
  lines.push("");
  for (const item of task.items) {
    const took =
      item.completed_ts && item.started_ts ? ` (${Math.round((item.completed_ts - item.started_ts) / 60)}m)` : "";
    lines.push(`- [${item.completed ? "x" : " "}] ${item.id} ${item.title}${took}${item.note ? ` - ${item.note}` : ""}`);
  }
  lines.push("");
  const edits = loadEdits(task.session);
  if (edits.length) {
    lines.push("## Edits");
    lines.push("");
    for (const edit of edits) {
      const before = edit.before ? ` from "${edit.before}"` : "";
      const after = edit.after ? ` to "${edit.after}"` : "";
      lines.push(`- ${edit.at} ${edit.kind} ${edit.target}${before}${after} - ${edit.reason}`);
    }
    lines.push("");
  }
  lines.push("## Acks");
  lines.push("");
  for (const ack of task.acks) {
    lines.push(`- ${new Date(ack.ts * 1000).toISOString()} ${ack.reason}${ack.text ? `: ${ack.text}` : ""}`);
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(task.summary || "(none)");
  lines.push("");
  const file = join(taskDir(task.session), stampedName(task, "md"));
  writeFileSync(file, lines.join("\n"));
  return file;
}

/** One scheduler pass: an unacked completion outranks an interval, and a nudge repeats. */
function tick(): number {
  if (!existsSync(SESSIONS_ROOT)) return 0;
  let fired = 0;
  for (const entry of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.indexOf("ses") !== 0) continue;
    const sid = entry.name;
    const task = loadTask(sid);
    if (!task || task.status !== "active") continue;
    const now = Date.now() / 1000;
    const due = loadDue(sid);

    if (due) {
      const last = task.last_nudge_ts || due.since;
      const gap = Math.max(180, task.ack_every_minutes * 60);
      if (now - last < gap) continue;
      const sent = sendWake(sid, wakeText(task, due));
      task.nudges += 1;
      task.last_nudge_ts = now;
      saveTask(sid, task);
      log(sid, `nudge #${task.nudges} ${sent.ok ? "sent" : sent.detail}`);
      if (sent.ok) fired += 1;
      continue;
    }

    // A checklist item the agent ticked off in the file itself always owes an ack.
    const fresh = task.items.find((i) => i.completed && task.acked_items.indexOf(i.id) < 0);
    if (fresh) {
      const index = task.items.findIndex((i) => i.id === fresh.id) + 1;
      const armed = armAck(sid, task, `item ${index}/${task.items.length} done`, fresh);
      log(sid, `completion ack armed: ${armed.sent}`);
      if (armed.sent === "wake sent") fired += 1;
      continue;
    }

    if (now < nextAckDue(task)) continue;
    const p = progress(task);
    const armed = armAck(sid, task, `${p.elapsed} min progress check`);
    log(sid, `interval ack armed: ${armed.sent}`);
    if (armed.sent === "wake sent") fired += 1;
  }
  return fired;
}

const TOOLS = [
  {
    name: "tele_task_start",
    description:
      "Open a long task: title, PRD, estimate, checklist items, and the ack interval YOU choose. " +
      "Items start completed:false; finish one by writing completed:true. Returns the file naming convention.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        prd: { type: "string" },
        estimate_minutes: { type: "number" },
        ack_every_minutes: { type: "number" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              estimate_minutes: { type: "number" },
              completed: { type: "boolean" },
            },
            required: ["title"],
          },
        },
      },
      required: ["title", "items"],
    },
  },
  {
    name: "tele_task_item",
    description: "Set an item's completed flag. A completion owes the owner an ack and locks your tools until tele_task_ack.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        completed: { type: "boolean" },
        status: { type: "string" },
        note: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "tele_task_edit",
    description:
      "Change the PRD, the title, the estimate, the ack interval or the checklist itself as the work evolves. " +
      "A reason is required and every change is appended to edits.json with before/after. Never leaves an ack owed.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
        prd: { type: "string" },
        title: { type: "string" },
        estimate_minutes: { type: "number" },
        ack_every_minutes: { type: "number" },
        add_items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" }, title: { type: "string" }, estimate_minutes: { type: "number" } },
            required: ["title"],
          },
        },
        remove_items: { type: "array", items: { type: "string" } },
        update_items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" }, title: { type: "string" }, estimate_minutes: { type: "number" } },
            required: ["id"],
          },
        },
      },
      required: ["reason"],
    },
  },
  {
    name: "tele_task_status",
    description: "Progress, elapsed, ETA, drift, next item, whether an ack is owed, and the checklist path.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tele_task_ack",
    description: "Record that the owner was acked; clears the tele-task lock until the next completion or interval.",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
  },
  {
    name: "tele_task_finish",
    description: "Close the task, archive the checklist and timings under the timestamp+id convention, return the final summary line.",
    inputSchema: { type: "object", properties: { summary: { type: "string" } } },
  },
  {
    name: "tele_task_list",
    description: "Every active task on this machine with progress and whether it owes an ack.",
    inputSchema: { type: "object", properties: {} },
  },
];

type RpcMessage = { id?: number | string; method?: string; params?: Record<string, unknown> };

function serve(): void {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue;
      }
      const id = message.id;
      const method = message.method || "";
      const respond = (result: unknown) => {
        if (id === undefined) return;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      };
      if (method === "initialize") {
        respond({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "tele-task", version: "2.0.0" },
        });
      } else if (method === "tools/list") {
        respond({ tools: TOOLS });
      } else if (method === "tools/call") {
        const params = (message.params || {}) as { name?: string; arguments?: Record<string, unknown> };
        try {
          respond(handleTool(String(params.name || ""), params.arguments || {}));
        } catch (error) {
          respond({ content: [{ type: "text", text: `error: ${(error as Error).message}` }], isError: true });
        }
      } else if (method === "ping") {
        respond({});
      } else if (method.indexOf("notifications/") === 0) {
        continue;
      } else if (id !== undefined) {
        process.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } }) + "\n",
        );
      }
    }
  });
}

const mode = process.argv[2] || "serve";
if (mode === "serve") {
  serve();
} else if (mode === "tick") {
  const fired = tick();
  if (process.argv.indexOf("--verbose") >= 0) process.stdout.write(`tele-task: ${fired} wake(s) sent\n`);
} else if (mode === "status") {
  process.stdout.write(JSON.stringify(handleTool("tele_task_status", {}), null, 2) + "\n");
} else {
  process.stderr.write("usage: tele-task serve|tick|status\n");
  process.exit(2);
}