import { AlarmClockIcon, ChevronRightIcon } from "lucide-react";
import { createContext, use } from "react";
import type { Item, ItemOf } from "~/api/types";
import { ToolBodyLoader } from "~/components/chat/toolBody";
import { Button } from "~/components/ui/button";
import { htmlLangTag, useLang, useT } from "~/i18n";
import { findAutomations } from "./automation";

export const AutomationTimeline = createContext<{
  items: Item[];
  origin: (id: string) => { threadId: string; nativeItemId: string } | undefined;
} | null>(null);
export const AutomationDraft = createContext<((text: string) => void) | undefined>(undefined);
export const AutomationMessage = createContext<ItemOf<"agent_message"> | null>(null);

export function runTime(next: string, zone: string, locale: string) {
  if (!next) return "";
  if (!/(?:Z|[+-]\d\d:?\d\d)$/i.test(next)) return zone ? next + " · " + zone : next;
  const date = new Date(next);
  try {
    return date.toLocaleString(locale, { timeZone: zone || undefined, dateStyle: "medium", timeStyle: "medium" })
      + (zone ? " · " + zone : "");
  } catch {
    return next;
  }
}

export function AutomationCard({ id }: { id: string | null }) {
  const t = useT();
  const locale = htmlLangTag(useLang());
  const timeline = use(AutomationTimeline);
  const message = use(AutomationMessage);
  const { tasks, pending } = timeline && message ? findAutomations(timeline.items, message, id, timeline.origin) : {};
  const origin = pending ? timeline?.origin(pending) : undefined;
  const draft = use(AutomationDraft);
  const fallback = id ? t("automation.task") : t("automation.list");
  const rows = tasks?.length ? tasks : [undefined];
  return (
    <div className="my-3 grid min-w-0 gap-2">
      {rows.map((task) => {
        const taskId = task?.id ?? id;
        const next = task && runTime(task.next, task.zone, locale);
        const action = task?.status === "active" ? t("automation.pause") : task?.status === "paused" ? t("automation.resume") : null;
        return (
          <details key={taskId ?? "list"} className="group/task min-w-0 rounded-xl border border-border bg-card text-sm text-foreground">
            <summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-accent/50">
              <AlarmClockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
                <span className="font-medium">{task?.title || fallback}</span>
                {next && <span className="text-xs tabular-nums">{t("automation.next")} · {next}</span>}
                <span className="text-xs text-muted-foreground">
                  {tasks ? tasks.length ? t("automation.snapshot") : t("automation.empty") : origin ? null : t("automation.missing")}
                  {task?.status && <> · {t(`automation.${task.status}` as const)}</>}
                </span>
              </span>
              <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground group-open/task:rotate-90" />
            </summary>
            <div className="grid gap-2 border-t border-border px-3 py-2.5 text-xs wrap-anywhere text-muted-foreground">
              {task?.schedule && <span>{task.schedule}</span>}
              {taskId && <span className="select-all font-mono">{taskId}</span>}
              {draft && <>
                <span>{t("automation.draft")}</span>
                <div className="flex flex-wrap gap-2">
                  {[taskId ? t("automation.check") : t("automation.list"), action].map((label) => label &&
                    <Button key={label} size="sm" variant="outline" onClick={() => draft(taskId ? label + " · " + taskId : label)}>{label}</Button>)}
                </div>
              </>}
            </div>
          </details>
        );
      })}
      {origin && <ToolBodyLoader threadId={origin.threadId} itemIds={[origin.nativeItemId]} />}
    </div>
  );
}
