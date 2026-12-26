import type { Tokens } from "marked";
import type { Item, ItemOf } from "~/api/types";
import { omittedBody } from "~/components/chat/subagent";

export interface AutomationToken extends Tokens.Generic {
  type: "automation";
  automationId: string | null;
}

const validId = /^Automation_[a-zA-Z0-9_-]{1,128}$/;

export function parseAutomation(src: string): AutomationToken | undefined {
  const match = /^ {0,3}\uE200genui\uE202([^\r\n\uE201]{1,8192})\uE201[ \t]*(?:\r?\n|$)/.exec(src);
  if (!match) return;
  try {
    const data = JSON.parse(match[1]!);
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1) return;
    const id = data.display_automation?.automation_id;
    if (typeof id === "string" && validId.test(id) && Object.keys(data.display_automation).length === 1) return { type: "automation", raw: match[0], automationId: id };
    if (data.list_automations && typeof data.list_automations === "object" && !Array.isArray(data.list_automations) && Object.keys(data.list_automations).length === 0)
      return { type: "automation", raw: match[0], automationId: null };
  } catch {
    return;
  }
}

export function pendingAutomation(src: string) {
  const prefix = "\uE200genui\uE202";
  const tail = src.replace(/^ {0,3}/, "");
  if (!tail || tail.length > 8200 || /[\r\n\uE201]/.test(tail)) return;
  if (prefix.startsWith(tail) || tail.startsWith(prefix)) return { type: "pendingAutomation", raw: src };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function label(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 256) : "";
}

function snapshot(value: unknown) {
  const task = record(value);
  const id = task.id;
  if (typeof id !== "string" || !validId.test(id)) return;
  const state = task.schedule_status;
  const status: "active" | "paused" | "finished" | undefined = state === "finished" || state === "active" || state === "paused" ? state
    : task.is_enabled === false ? "paused" : task.is_enabled === true ? "active" : undefined;
  const next = label(task.next_run_time);
  return { id, title: label(task.title), status, next: Number.isFinite(Date.parse(next)) ? next : "",
    schedule: label(task.display_schedule), zone: label(task.default_timezone) };
}

export function findAutomations(items: Item[], message: ItemOf<"agent_message">, id: string | null, origin: (id: string) => { threadId: string } | undefined) {
  const thread = origin(message.id)?.threadId;
  if (!thread?.startsWith("codex:")) return {};
  if (!message.turnId) return {};
  const messageIndex = items.findIndex((item) => item.id === message.id);
  for (let i = messageIndex - 1; i >= 0; i--) {
    const call = items[i]!;
    if (origin(call.id)?.threadId !== thread) continue;
    if (call.type === "turn_end" || call.type === "user_message") break;
    if (call.turnId !== message.turnId || call.type !== "tool_call" || call.kind !== "mcp" || call.status !== "completed"
      || !/^codex_apps: automations\.(create|update|peek|list)$/.test(call.title)) continue;
    if (!id && !call.title.endsWith(".list")) continue;
    if (omittedBody(call)) return { pending: call.id };
    const outer = record(record(call.output).structuredContent);
    const body = record(outer.structuredContent ?? outer);
    if (record(call.output).isError === true || outer.isError === true || outer.success === false
      || body.success === false || body.status === "ERROR") continue;
    const list = Array.isArray(body.automations) ? body.automations : undefined;
    if (!id && !list) continue;
    const unique = new Map<string, NonNullable<ReturnType<typeof snapshot>>>();
    for (const entry of list ?? [body.automation]) {
      const task = snapshot(entry);
      if (task && (!id || task.id === id) && !unique.has(task.id)) unique.set(task.id, task);
    }
    const tasks = [...unique.values()];
    if (tasks.length || (!id && !list?.length)) return { tasks };
  }
  return {};
}
