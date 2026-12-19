import { useLayoutEffect, useRef, useState } from "react";
import { focusComposer } from "~/components/chat/Composer";
import { isQuickChatFolder } from "~/components/sidebar/Sidebar";
import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/overlay";
import { Spinner } from "~/components/ui/primitives";
import { useT } from "~/i18n";
import { samePath } from "~/lib/format";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import type { BranchPlan } from "./branchDecision";
import { buildBranchContext, type BranchContext } from "./handoff";

export type ConfirmHandoffPlan = Extract<BranchPlan, { kind: "confirm_handoff" }>;
export type NativeBranchPlan = Extract<BranchPlan, { kind: "native_fork" | "native_fork_edit" }>;
export type BranchDialogPlan = Exclude<BranchPlan, { kind: "native_fork" }>;

export async function executeImmediateBranchPlan(
  plan: Exclude<BranchPlan, { kind: "confirm_handoff" }>,
  imagesNotRestoredMessage: string,
) {
  if (plan.kind === "native_fork" || plan.kind === "native_fork_edit") {
    const editing = plan.kind === "native_fork_edit";
    const result = await actions.forkThread(
      plan.threadId, editing ? plan.beforeTurnId : plan.turnId, editing ? plan.draftContent : undefined,
    );
    if (!result) return false;
    if (editing) {
      if (!result.restoredImages) toast.info(imagesNotRestoredMessage);
      focusComposer(result.thread.id);
    }
    return true;
  }
  const { projects, app } = useStore.getState();
  const cwd = plan.projectPath?.trim() || null;
  const projectPath = !cwd || isQuickChatFolder(cwd, projects, app)
    ? null : (projects.find((project) => samePath(project.path, cwd))?.path ?? cwd);
  const { restoredImages, draftKey } = actions.startBranchDraft({
    projectPath,
    agentId: plan.agentId,
    branch: null,
    draftContent: plan.draftContent,
  });
  if (!restoredImages) toast.info(imagesNotRestoredMessage);
  focusComposer(draftKey);
  return true;
}

export function BranchHandoffDialog({
  plan,
  loadContext,
  nativePlan,
  onClose,
}: {
  plan: BranchDialogPlan;
  loadContext?: () => Promise<BranchContext>;
  nativePlan?: NativeBranchPlan;
  onClose: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const submit = async (run: () => Promise<boolean>) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      if (await run() && mounted.current) onClose();
    } catch (error) {
      if (mounted.current) toast.error(errorMessage(error));
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const handoff = plan.kind === "confirm_handoff" ? plan : null;
  const confirmHandoff = async (contextPlan: ConfirmHandoffPlan) => {
    const built = loadContext ? await loadContext() : buildBranchContext(contextPlan.thread, contextPlan.slice);
    if (!mounted.current) return false;
    const { restoredImages, draftKey } = actions.startBranchDraft({
      projectPath: contextPlan.thread.cwd,
      agentId: contextPlan.thread.agentId,
      branch: built.context
        ? {
            sourceThreadId: contextPlan.thread.id,
            sourceTitle: contextPlan.thread.title,
            sourceAgentId: contextPlan.thread.agentId,
            mode: contextPlan.mode,
            ...built,
          }
        : null,
      draftContent: contextPlan.draftContent,
    });
    if (contextPlan.draftContent && !restoredImages) toast.info(t("history.imagesNotRestored"));
    focusComposer(draftKey);
    return true;
  };

  const confirm = () => void submit(() => plan.kind === "confirm_handoff"
    ? confirmHandoff(plan)
    : executeImmediateBranchPlan(plan, t("history.imagesNotRestored")));
  const forkNative = () => void submit(async () => {
    if (nativePlan) return executeImmediateBranchPlan(nativePlan, t("history.imagesNotRestored"));
    return !!handoff && !!await actions.forkThread(handoff.thread.id);
  });

  const isReadOnly = !!handoff && !handoff.thread.resumable;
  const showWholeOption = !!handoff && !isReadOnly && handoff.canForkWhole && handoff.mode === "fork";
  const showOptions = !!handoff && (!!nativePlan || showWholeOption);
  const nativeAtTurn = !!nativePlan && (nativePlan.kind === "native_fork_edit" || !!nativePlan.turnId);
  const nativeAction = t(nativeAtTurn ? "handoff.branchNativeOnly" : "handoff.forkWholeAction");
  const titleKey = plan.kind === "fresh_draft" ? "history.editInNewChatTitle"
    : plan.kind === "native_fork_edit" ? "history.editInBranchTitle"
    : nativePlan ? "handoff.branchScopeTitle"
    : isReadOnly ? "handoff.readOnlyBranchTitle"
    : showWholeOption ? "handoff.nativeMidForkUnavailableTitle"
    : plan.mode === "edit" ? "handoff.nativeEditUnavailableTitle"
    : "handoff.nativeForkUnavailableTitle";
  const bodyKey = plan.kind === "fresh_draft" ? "history.editInNewChatBody"
    : plan.kind === "native_fork_edit" ? "history.editInBranchBody"
    : loadContext ? "handoff.combinedBranchBody"
    : isReadOnly ? "handoff.readOnlyBranchBody"
    : "handoff.nativeForkUnavailableBody";
  const confirmKey = plan.kind === "fresh_draft" ? "history.editInNewChatConfirm"
    : plan.kind === "native_fork_edit" ? "history.editInBranchConfirm"
    : showOptions ? "handoff.branchFromHereAction" : "handoff.nativeForkFallbackConfirm";

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-md" showClose={!busy}>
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
                    <span>{t(nativeAtTurn ? "handoff.branchNativeOnlyDesc" : "handoff.forkWholeDesc")}</span>
                  </li>
                </ul>
              </>
            ) : (
              <DialogDescription>{t(bodyKey)}</DialogDescription>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t("common.cancel")}
            </Button>
            {showOptions ? (
              <Button variant="outline" onClick={forkNative} disabled={busy}>
                {nativeAction}
              </Button>
            ) : null}
            <Button onClick={confirm} disabled={busy}>
              {busy ? <Spinner className="size-3.5" /> : null}
              {t(confirmKey)}
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
