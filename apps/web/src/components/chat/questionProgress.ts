import { getSession, pairedDraftStorageKey } from "~/api/session";
import type { Question } from "~/api/types";
import type { QuestionDraft } from "./questionForm";

/** How far the user got with a question card, kept while they look at something else. */
export interface QuestionProgress {
  answers: Record<string, QuestionDraft>;
  index: number;
}

interface Stored extends QuestionProgress {
  /** An agent may number its requests anew after a restart, so the id alone could name another. */
  asked: string;
}

// Browser sessionStorage already isolates origins and tabs. A replacement pairing on the same
// origin needs an extra boundary; only the public device ID, never the token, enters the key.
const storageKey = () => "verre:question-progress:" + (pairedDraftStorageKey(getSession()) ?? "local");
const MAX_KEPT = 20;

const entryKey = (threadId: string, requestId: string) => `${threadId}\n${requestId}`;
export const questionIdentity = (questions: readonly Question[]) => JSON.stringify(questions.map(q => [q.id, q.text, q.header, q.choices.map(c => [c.label, c.description, c.preview]), q.multiSelect, q.allowFreeText, q.required]));

let currentKey: string | undefined;
let kept: Map<string, Stored> | undefined;

function entries() {
  const key = storageKey();
  if (kept && key === currentKey) return kept;
  currentKey = key;
  try {
    kept = new Map(JSON.parse(sessionStorage.getItem(key) ?? "[]") as [string, Stored][]);
  } catch {
    kept = new Map();
  }
  return kept;
}

function save() {
  try {
    const all = entries();
    if (all.size) sessionStorage.setItem(currentKey!, JSON.stringify([...all]));
    else sessionStorage.removeItem(currentKey!);
  } catch {
    // Without storage it lasts until the page reloads.
  }
}

export function questionProgress(threadId: string, requestId: string, questions: readonly Question[]): QuestionProgress | null {
  const stored = entries().get(entryKey(threadId, requestId));
  return stored?.asked === questionIdentity(questions) ? stored : null;
}

export function keepQuestionProgress(threadId: string, requestId: string, questions: readonly Question[], progress: QuestionProgress) {
  const key = entryKey(threadId, requestId);
  const all = entries();
  all.delete(key);
  all.set(key, { ...progress, asked: questionIdentity(questions) });
  for (const oldest of all.keys()) {
    if (all.size <= MAX_KEPT) break;
    all.delete(oldest);
  }
  save();
}

export function forgetQuestionProgress(threadId: string, requestId: string) {
  if (entries().delete(entryKey(threadId, requestId))) save();
}
