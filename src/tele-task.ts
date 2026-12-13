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
