import { ChevronLeftIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { ItemOf, RequestResolution } from "~/api/types";
import { Markdown } from "~/components/chat/Markdown";
import { Button } from "~/components/ui/button";
import { OverlayScrollArea } from "~/ext/ui/OverlayScrollArea";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions } from "~/state/store";

export function QuestionPanel({ item, threadId }: { item: ItemOf<"request">; threadId: string }) {
  const t = useT();
  const name = useId();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [free, setFree] = useState<Record<string, string>>({});
  const [index, setIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const questions = item.body.type === "questions" ? item.body.questions : [];
  const question = questions[index];
  const selected = question ? answers[question.id] ?? [] : [];
  const text = question ? free[question.id] ?? "" : "";
  const answered = (id: string) => (answers[id]?.length ?? 0) > 0 || !!free[id]?.trim();
  const last = index >= questions.length - 1;
  const ready = last
    ? questions.every((entry) => !entry.required || answered(entry.id))
    : !question?.required || answered(question.id);

  async function respond(resolution: RequestResolution) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    if (!await actions.respond(threadId, item.requestId, resolution)) {
      inFlight.current = false;
      setSending(false);
    }
  }

  return (
    <form
      aria-label={t("request.waiting")}
      className="mx-auto flex min-w-0 w-full max-w-(--chat-content-max-width) flex-col overflow-hidden rounded-xl border bg-card text-foreground shadow-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || inFlight.current) return;
        if (!last) {
          setIndex(index + 1);
          return;
        }
        const values = Object.fromEntries(questions.flatMap(({ id }) => {
          const typed = free[id]?.trim();
          const answer = [...(answers[id] ?? []), ...(typed ? [typed] : [])];
          return answer.length ? [[id, answer]] : [];
        }));
        void respond({ type: "answered", answers: values });
      }}
    >
      <div className="flex min-w-0 items-center justify-between gap-3 px-3.5 pt-2.5 text-xs text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">
          {question?.header && question.header.trim() !== question.text.trim() ? question.header : t("request.waiting")}
        </span>
        {questions.length > 1 ? <span className="shrink-0 tabular-nums">{index + 1} / {questions.length}</span> : null}
      </div>
      <OverlayScrollArea className="max-h-[42dvh]">
        <div className="min-w-0 px-3.5 pt-1.5 pb-2 sm:pb-3">
          <div id={name} className="min-w-0 text-sm font-medium wrap-anywhere">
            <Markdown text={question?.text || item.title} />
            {question && !question.required ? <span className="text-xs font-normal text-muted-foreground">{t("request.optional")}</span> : null}
          </div>
          {index === 0 && item.detail && item.detail.trim() !== (question?.text ?? item.title).trim() && item.detail.trim() !== question?.header?.trim() ? (
            <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground wrap-anywhere">{item.detail}</p>
          ) : null}
          {question && question.choices.length > 0 ? (
            <fieldset aria-labelledby={name} disabled={sending} className="mt-2 flex min-w-0 flex-col gap-0.5">
              {question.choices.map((choice, optionIndex) => {
                const checked = selected.includes(choice.label);
                return (
                  <div key={optionIndex} className={cn("min-w-0 rounded-md", checked && "bg-primary/8")}>
                    <label className="flex min-h-10 min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-sm hover:bg-accent/60 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring max-sm:min-h-11">
                      <input
                        type={question.multiSelect ? "checkbox" : "radio"}
                        name={name}
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        checked={checked}
                        onChange={() => {
                          const next = question.multiSelect
                            ? checked ? selected.filter((value) => value !== choice.label) : [...selected, choice.label]
                            : [choice.label];
                          setAnswers({ ...answers, [question.id]: next });
                          if (!question.multiSelect) setFree({ ...free, [question.id]: "" });
                        }}
                      />
                      <span className="min-w-0 wrap-anywhere">
                        <span className="block font-medium">{choice.label}</span>
                        {choice.description && choice.description !== choice.label ? (
                          <span className="mt-0.5 block whitespace-pre-wrap text-xs text-muted-foreground">{choice.description}</span>
                        ) : null}
                      </span>
                    </label>
                    {choice.preview ? (
                      <details className="px-2 pb-2 ps-8 text-xs text-muted-foreground">
                        <summary className="cursor-pointer">{t("open.preview")}</summary>
                        <Markdown text={choice.preview} />
                      </details>
                    ) : null}
                  </div>
                );
              })}
            </fieldset>
          ) : null}
        </div>
      </OverlayScrollArea>
      {question?.allowFreeText ? (
        <div className="border-t px-3.5 pt-2.5">
          <textarea
            key={question.id}
            aria-label={t("request.otherPlaceholder")}
            placeholder={t("request.otherPlaceholder")}
            value={text}
            disabled={sending}
            rows={2}
            onChange={(event) => {
              const value = event.target.value;
              setFree({ ...free, [question.id]: value });
              if (!question.multiSelect && value.trim()) setAnswers({ ...answers, [question.id]: [] });
            }}
            className="block max-h-36 min-h-11 w-full resize-y rounded-md border border-input bg-background px-2.5 py-2 text-sm outline-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24"
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        {index > 0 ? <Button size="sm" type="button" variant="ghost-muted" disabled={sending} onClick={() => setIndex(index - 1)}>
          <ChevronLeftIcon className="size-3.5" />
          {t("request.previous")}
        </Button> : null}
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" type="button" variant="ghost-muted" disabled={sending} onClick={() => void respond({ type: "cancelled" })}>
            {t("request.dismiss")}
          </Button>
          <Button size="sm" type="submit" disabled={!ready || sending} aria-busy={sending}>
            {t(last ? "questions.submit" : "questions.next")}
          </Button>
        </div>
      </div>
    </form>
  );
}
