import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/overlay";
import { Spinner } from "~/components/ui/primitives";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import type { BranchPlan } from "./branchDecision";
import { buildBranchContext, type BranchContext } from "./handoff";

export type ConfirmHandoffPlan = Extract<BranchPlan, { kind: "confirm_handoff" }>;
export type NativeBranchPlan = Extract<BranchPlan, { kind: "native_fork" | "native_fork_edit" }>;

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
  loadContext,
  nativePlan,
  onClose,
}: {
  plan: ConfirmHandoffPlan;
  loadContext?: () => Promise<BranchContext>;
  nativePlan?: NativeBranchPlan;
  onClose: () => void;
}) {
  const t = useT();
  const [loading, setLoading] = useState(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const confirmHandoff = async () => {
    if (loading) return;
    let built: BranchContext;
    if (loadContext) {
      setLoading(true);
      try {
        built = await loadContext();
      } catch (error) {
        if (mounted.current) toast.error(errorMessage(error));
        return;
      } finally {
        if (mounted.current) setLoading(false);
      }
      if (!mounted.current) return;
    } else {
      built = buildBranchContext(plan.thread, plan.slice);
    }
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

  const forkNative = () => {
    onClose();
    if (nativePlan) executeImmediateBranchPlan(nativePlan, t("history.imagesNotRestored"));
    else void actions.forkThread(plan.thread.id);
  };

  const isReadOnly = !plan.thread.resumable;
  const showWholeOption = !isReadOnly && plan.canForkWhole && plan.mode === "fork";
  const showOptions = !!nativePlan || showWholeOption;
  const nativeAction = t(nativePlan && (nativePlan.kind === "native_fork_edit" || nativePlan.turnId)
    ? "handoff.branchNativeOnly" : "handoff.forkWholeAction");
  const titleKey = nativePlan ? "handoff.branchScopeTitle" : isReadOnly
    ? "handoff.readOnlyBranchTitle"
    : showWholeOption
      ? "handoff.nativeMidForkUnavailableTitle"
      : plan.mode === "edit"
        ? "handoff.nativeEditUnavailableTitle"
        : "handoff.nativeForkUnavailableTitle";
  const bodyKey = isReadOnly ? "handoff.readOnlyBranchBody" : "handoff.nativeForkUnavailableBody";

  return (
    <Dialog open onOpenChange={(open) => !open && !loading && onClose()}>
      <DialogPopup className="max-w-md" showClose={!loading}>
        <div className="flex min-h-0 flex-col gap-4 p-5">
          <div className="flex flex-col gap-2 pe-8">
            <DialogTitle>{t(titleKey)}</DialogTitle>
            {showOptions ? (
              <>
                <DialogDescription>{t(nativePlan ? "handoff.branchScopeBody" : "handoff.nativeMidForkUnavailableBody")}</DialogDescription>
                <ul className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  <li>
                    <span className="font-medium text-foreground">{t("handoff.branchFromHereAction")}</span>
                    <span>{t(loadContext ? "handoff.combinedBranchFromHereDesc" : "handoff.branchFromHereDesc")}</span>
                  </li>
                  <li>
                    <span className="font-medium text-foreground">{nativeAction}</span>
                    <span>{t(nativePlan && (nativePlan.kind === "native_fork_edit" || nativePlan.turnId) ? "handoff.branchNativeOnlyDesc" : "handoff.forkWholeDesc")}</span>
                  </li>
                </ul>
              </>
            ) : (
              <DialogDescription>{t(loadContext ? "handoff.combinedBranchBody" : bodyKey)}</DialogDescription>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={loading}>
              {t("common.cancel")}
            </Button>
            {showOptions ? (
              <Button variant="outline" onClick={forkNative} disabled={loading}>
                {nativeAction}
              </Button>
            ) : null}
            <Button onClick={() => void confirmHandoff()} disabled={loading}>
              {loading ? <Spinner className="size-3.5" /> : null}
              {t(showOptions ? "handoff.branchFromHereAction" : "handoff.nativeForkFallbackConfirm")}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
