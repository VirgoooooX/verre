import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/overlay";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { toast } from "~/state/toast";
import type { BranchPlan } from "./branchDecision";
import { buildBranchContext } from "./handoff";

export type ConfirmHandoffPlan = Extract<BranchPlan, { kind: "confirm_handoff" }>;

export function executeImmediateBranchPlan(
  plan: Exclude<BranchPlan, { kind: "confirm_handoff" }>,
  imagesNotRestoredMessage: string,
) {
  if (plan.kind === "native_fork") {
    void actions.forkThread(plan.threadId, plan.turnId);
    return;
  }
  if (plan.kind === "native_fork_edit") {
    void actions.forkAndEdit(plan.threadId, plan.beforeTurnId, plan.draftContent).then((result) => {
      if (result.ok && !result.restoredImages) toast.info(imagesNotRestoredMessage);
    });
    return;
  }
  const { restoredImages } = actions.startBranchDraft({
    projectPath: plan.projectPath,
    agentId: plan.agentId,
    branch: null,
    draftContent: plan.draftContent,
  });
  if (!restoredImages) toast.info(imagesNotRestoredMessage);
}

export function BranchHandoffDialog({
  plan,
  onClose,
}: {
  plan: ConfirmHandoffPlan;
  onClose: () => void;
}) {
  const t = useT();

  const confirmHandoff = () => {
    const built = buildBranchContext(plan.thread, plan.slice);
    const { restoredImages } = actions.startBranchDraft({
      projectPath: plan.thread.cwd,
      agentId: plan.thread.agentId,
      branch: built.context
        ? {
            sourceThreadId: plan.thread.id,
            sourceTitle: plan.thread.title,
            sourceAgentId: plan.thread.agentId,
            mode: plan.mode,
            ...built,
          }
        : null,
      draftContent: plan.draftContent,
    });
    if (plan.draftContent && !restoredImages) toast.info(t("history.imagesNotRestored"));
    onClose();
  };

  const forkWhole = () => {
    onClose();
    void actions.forkThread(plan.thread.id);
  };

  const showWholeOption = plan.canForkWhole && plan.mode === "fork";
  const titleKey = showWholeOption
    ? "handoff.nativeMidForkUnavailableTitle"
    : plan.mode === "edit"
      ? "handoff.nativeEditUnavailableTitle"
      : "handoff.nativeForkUnavailableTitle";

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-md">
        <div className="flex min-h-0 flex-col gap-4 p-5">
          <div className="flex flex-col gap-2 pe-8">
            <DialogTitle>{t(titleKey)}</DialogTitle>
            {showWholeOption ? (
              <>
                <DialogDescription>{t("handoff.nativeMidForkUnavailableBody")}</DialogDescription>
                <ul className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  <li>
                    <span className="font-medium text-foreground">{t("handoff.branchFromHereAction")}</span>
                    <span>{t("handoff.branchFromHereDesc")}</span>
                  </li>
                  <li>
                    <span className="font-medium text-foreground">{t("handoff.forkWholeAction")}</span>
                    <span>{t("handoff.forkWholeDesc")}</span>
                  </li>
                </ul>
              </>
            ) : (
              <DialogDescription>{t("handoff.nativeForkUnavailableBody")}</DialogDescription>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            {showWholeOption ? (
              <Button variant="outline" onClick={forkWhole}>
                {t("handoff.forkWholeAction")}
              </Button>
            ) : null}
            <Button onClick={confirmHandoff}>
              {t(showWholeOption ? "handoff.branchFromHereAction" : "handoff.nativeForkFallbackConfirm")}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
