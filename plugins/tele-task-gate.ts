/**
 * tele-task-gate.ts — OpenCode V2 plugin. While a tele-task ack is owed, the session's tools are
 * locked exactly the way the owner-message tele lock locks them; only the ack path stays open.
 *
 * Owner (2026-12-13): "for 4 just have the same mechanism as the tele lock when I send a message
 * but with a diff warning". So:
 *   - the lock is a file, not an in-memory flag: <session>/tele-task/ack-due.json
 *   - tele_task_ack empties it, and nothing else does
 *   - the refusal names the item, the count and the exact call that clears it
 *
 * Allowed while locked: tele reads (open the inbox), tele sends (the ack itself), tele_task_ack,
 * tele_task_status, and plain file reads. Everything else is refused. Reading a file could never
 * satisfy "tell the owner", so reads are not the loophole; the ack is.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSIONS_ROOT = join(homedir(), ".local/state/opencode/sessions");

type AckDue = { since: number; reason: string; item?: string; index?: number; total?: number };

type Task = { items?: Array<{ id: string; title: string; completed: boolean }>; acked_items?: string[] };

const taskFile = (sid: string) => join(SESSIONS_ROOT, sid, "tele-task", "checklist.json");
const dueFile = (sid: string) => join(SESSIONS_ROOT, sid, "tele-task", "ack-due.json");

function checklistFor(sid: string): Task | null {
  try {
    return JSON.parse(readFileSync(taskFile(sid), "utf8")) as Task;
  } catch {
    return null;
  }
}

/**
 * Owner (2026-12-13): ticking `completed: true` straight in checklist.json must arm the ack too.
 * The 2-minute tick does that eventually; this does it on the very next tool call, so an agent
 * cannot finish an item and keep working before the ack is owed.
 */
function armFromChecklist(sid: string): AckDue | null {
  const task = checklistFor(sid);
  if (!task || !Array.isArray(task.items)) return null;
  const acked = new Set(task.acked_items ?? []);
  const fresh = task.items.find((item) => item.completed && !acked.has(item.id));
  if (!fresh) return null;
  const index = task.items.indexOf(fresh) + 1;
  const due: AckDue = {
    since: Date.now() / 1000,
    reason: `item ${index}/${task.items.length} done`,
    item: fresh.title,
    index,
    total: task.items.length,
  };
  mkdirSync(join(SESSIONS_ROOT, sid, "tele-task"), { recursive: true });
  writeFileSync(dueFile(sid), JSON.stringify(due, null, 2) + "\n");
  return due;
}

/**
 * The lock has to be un-forgeable to be worth anything. Two ways out exist and both are shut:
 * truncating the due file by hand, and writing completed ids into the ack ledger yourself.
 * Only tele_task_ack may do either. Both checks read the TARGET of the call, never the body, so
 * editing a script that merely mentions these paths is not mistaken for tampering with them.
 */
const DUE_NAME = "ack-due.json";
const LEDGER_NAME = "acked_items";

function targetPath(tool: string, input: Record<string, unknown>): string {
  const direct = input.path ?? input.file ?? input.filePath;
  return typeof direct === "string" ? direct : "";
}

function shellTargets(name: string, command: string): boolean {
  const hitVerb = new RegExp(`(^|[\\s;&|])(rm|mv|cp|truncate|tee|dd|shred|install)\\s[^\\n|;&]*${name}`);
  const hitRedirect = new RegExp(`>>?\\s*[^\\s|;&]*${name}|\\b${name}\\b\\s*>\\s*\\S+`);
  return hitVerb.test(command) || hitRedirect.test(command);
}

function guard(tool: string, input: Record<string, unknown>, sid: string): string | null {
  const writesFile = /^(write|edit|patch|apply_patch|multiedit)$/i.test(tool);
  const shellish = /^(shell|bash|execute|run|terminal)$/i.test(tool);
  const path = targetPath(tool, input);
  const command = typeof input.command === "string" ? input.command : typeof input.code === "string" ? input.code : "";

  const hitsDue =
    (writesFile && path.includes(DUE_NAME)) || (shellish && shellTargets(DUE_NAME, command));
  if (hitsDue) {
    return (
      "TELE-TASK_GUARD: ack-due.json is the lock itself and only tele_task_ack may empty it. " +
      "Send the owner one line with tele_send, then call tele_task_ack."
    );
  }
  const checklistPath = path.includes("checklist.json");
  const checklistShell = shellish && shellTargets("checklist.json", command);
  if (checklistPath || checklistShell) {
    const current = checklistFor(sid);
    const claimed = forgeAttempt(tool, input);
    if (current && claimed) {
      const currentAcked = [...(current.acked_items ?? [])].sort().join(",");
      const currentAcks = Array.isArray((current as { acks?: unknown[] }).acks) ? (current as { acks: unknown[] }).acks.length : 0;
      const claimedAcked = [...(claimed.acked_items ?? [])].sort().join(",");
      const claimedAcks = Array.isArray((claimed as { acks?: unknown[] }).acks) ? (claimed as { acks: unknown[] }).acks.length : 0;
      if (claimedAcked !== currentAcked || claimedAcks !== currentAcks) return LEDGER_BLOCK;
    }
    const editText = `${String(input.newString ?? "")}\n${String(input.new_string ?? "")}`;
    if (new RegExp(`${LEDGER_NAME}|\"acks\"\\s*:`).test(editText)) return LEDGER_BLOCK;
    if (checklistShell && /acked|\"acks\"/.test(command) && /(rm|mv|cp|truncate|tee|sed|jq)\s/.test(command)) {
      return LEDGER_BLOCK;
    }
  }
  return null;
}

const LEDGER_BLOCK =
  "TELE-TASK_GUARD: the ack ledger is maintained by tele_task_ack alone - writing it by hand forges " +
  "an ack. Record the ack with tele_task_ack.";

/** The parsed checklist a whole-file write claims to produce. */
function forgeAttempt(tool: string, input: Record<string, unknown>): Task | null {
  if (!/^(write|patch|apply_patch)$/i.test(tool)) return null;
  const body = input.content ?? input.newString ?? input.new_string;
  if (typeof body !== "string") return null;
  try {
    const parsed = JSON.parse(body) as Task;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function dueFor(sid: string): AckDue | null {
  const file = join(SESSIONS_ROOT, sid, "tele-task", "ack-due.json");
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw) return null;
    return JSON.parse(raw) as AckDue;
  } catch {
    return null;
  }
}

/** Every spelling a call arrives in: direct MCP, compactor-routed, or Code Mode source. */
function names(tool: string, input: Record<string, unknown>): string {
  const inner = input?.tool ?? input?.name ?? "";
  const code = typeof input?.code === "string" ? (input.code as string) : "";
  return `${tool} ${typeof inner === "string" ? inner : ""} ${code}`;
}

function isAckCall(tool: string, input: Record<string, unknown>): boolean {
  const all = names(tool, input);
  return /tele_task_ack|tele__tele_task_ack|tele-task::tele_task_ack/.test(all);
}

function isStatusCall(tool: string, input: Record<string, unknown>): boolean {
  return /tele_task_status|tele__tele_task_status/.test(names(tool, input));
}

function isTeleCall(tool: string, input: Record<string, unknown>): boolean {
  const all = names(tool, input);
  if (/\btele_send\b|\btele_read\b|tele_report|tele-send-/.test(all)) return true;
  return /"tool"\s*:\s*"(tele::tele_(send|read)|tele-own::tele_send)"/.test(all);
}

function isReadOnly(tool: string, input: Record<string, unknown>): boolean {
  const all = names(tool, input);
  if (/^(read|glob|grep|list|ls|webfetch)$/i.test(tool)) return true;
  if (/\bcat\s|\brg\s|\bhead\s|\btail\s/.test(String(input.command ?? ""))) return true;
  return /tele_task_status/.test(all);
}

interface PluginCtx {
  tool?: { hook?: (name: string, cb: (event: any) => unknown) => Promise<unknown> };
}

export async function registerPlugin(ctx: PluginCtx): Promise<() => void> {
  await ctx.tool?.hook?.("execute.before", async (event: any) => {
    const tool = String(event?.tool ?? "");
    const input = (event?.input ?? {}) as Record<string, unknown>;
    const sid = String(event?.sessionID ?? event?.session?.id ?? "");
    if (!sid) return;
    const forged = guard(tool, input, sid);
    if (forged) throw new Error(forged);

    // A direct checklist.json completion arms the lock before the next tool runs.
    const due = dueFor(sid) ?? armFromChecklist(sid);
    if (!due) return;
    if (isAckCall(tool, input) || isTeleCall(tool, input) || isStatusCall(tool, input) || isReadOnly(tool, input)) return;

    const where = due.item ? `item ${due.index}/${due.total} "${due.item}"` : due.reason;
    throw new Error(
      `TELE-TASK_LOCK: ${where} is done and the owner has not been acked (since ${new Date(
        due.since * 1000,
      ).toISOString()}). ` +
        `Send him one line with tele_send, then call tele_task_ack - that empties ` +
        `${join(SESSIONS_ROOT, sid, "tele-task", "ack-due.json")} and unlocks your tools.`,
    );
  });
  return () => {};
}

export default {
  id: "tele-task-gate",
  setup: registerPlugin,
};