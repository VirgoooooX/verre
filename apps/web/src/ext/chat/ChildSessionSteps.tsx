import { LayersIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { ItemOf } from "~/api/types";
import { useT } from "~/i18n";
import { useFindReveal } from "~/components/chat/threadFind";
import { WorkLogRow } from "~/components/chat/WorkLog";

function isStepRunning(step: ItemOf<"tool_call">) {
  return step.status === "in_progress" || step.status === "pending";
}

export function ChildSessionSteps({
  steps,
  renderStep,
}: {
  steps: ItemOf<"tool_call">[];
  renderStep: (step: ItemOf<"tool_call">) => ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const running = steps.filter(isStepRunning);
  const done = steps.filter((step) => !isStepRunning(step));
  const failed = done.filter((step) => step.status === "failed").length;

  useFindReveal(
    (itemId) => done.some((step) => step.id === itemId),
    () => setOpen(true),
  );

  if (steps.length === 0) return null;

  const doneLabel = done.length === 1 ? t("group.completedOne") : t("group.completed", { n: done.length });
  const failedLabel = failed === 0 ? null : failed === 1 ? t("group.failedOne") : t("group.failed", { n: failed });

  return (
    <div className="ms-7 mb-1.5 w-[calc(100%-1.75rem)] border-s border-border/70 ps-2.5">
      {done.length > 0 ? (
        <WorkLogRow
          icon={<LayersIcon className="size-3.5" />}
          expanded={open}
          onToggle={() => setOpen(!open)}
          label={
            <>
              {doneLabel}
              {failedLabel ? (
                <>
                  <span className="text-muted-foreground/60"> · </span>
                  <span className="text-[#c80000]/40 dark:text-red-400/38">{failedLabel}</span>
                </>
              ) : null}
            </>
          }
        >
          {open ? (
            <div className="ms-3 mt-0.5 mb-1 border-l border-border/70 ps-2">
              {done.map((step) => (
                <div key={step.id} data-item-id={step.id}>
                  {renderStep(step)}
                </div>
              ))}
            </div>
          ) : null}
        </WorkLogRow>
      ) : null}
      {running.map((step) => (
        <div key={step.id} data-item-id={step.id}>
          {renderStep(step)}
        </div>
      ))}
    </div>
  );
}
