import { AlertTriangleIcon, AppWindowIcon, FileIcon, FolderIcon, ImagePlusIcon, InfoIcon, PlusIcon, PuzzleIcon, SlashIcon, SparklesIcon, XIcon } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { FsFindResult } from "~/api/bindings/FsFindResult";
import type { AgentInfo, ConfigOption, ContentBlock, MentionKind, MentionTarget, QueuedMessage, SlashCommand, ThreadSummary, ThreadUsage } from "~/api/types";
import { useT } from "~/i18n";
import { basename } from "~/lib/format";
import { getDesktopChrome, listenFileDrops, pickSystemFiles } from "~/lib/desktopChrome";
import { sendsMessage } from "~/lib/keyboard";
import { insertBlock } from "~/lib/quote";
import { cn } from "~/lib/utils";
import { usePrefs } from "~/state/prefs";
import type { DraftAttachment } from "~/state/draftStorage";
import { actions, attachmentErrorMessage, emptyDraft, isSending, shownOutgoing, nextAttachmentId, useStore } from "~/state/store";
import { addAttachment, attachmentBlock, AttachmentError, IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_MESSAGE_IMAGE_BYTES, removeAttachment } from "~/api/attachments";
import { errorMessage, toast } from "~/state/toast";
import { Dialog, DialogDescription, DialogPopup, DialogTitle, Menu, MenuItem, MenuItemHint, MenuPopup, MenuTrigger, Tip } from "../ui/overlay";
import { Button } from "../ui/button";
import { OverlayScrollArea } from "~/ext/ui/OverlayScrollArea";
import { Spinner } from "../ui/primitives";
import { composerControlClass } from "./OptionPicker";
import { HarnessModelPicker } from "~/ext/model-picker/HarnessModelPicker";
import { ComposerUsage } from "~/ext/model-picker/ComposerUsage";
import { rateLimitSource } from "./RateLimits";
import { unlistedCommand } from "./slashCommand";

type Trigger = { kind: "mention" | "command"; query: string; start: number; end: number; directory?: string; cancelEnd?: number };

function findTrigger(text: string, caret: number, active?: Trigger | null): Trigger | null {
  const before = text.slice(0, caret);
  if (active?.directory) {
    const token = before.slice(active.start);
    const prefix = `@${active.directory}`;
    if (token.startsWith(prefix) && /^[^\s@]*$/.test(token.slice(prefix.length))) {
      return { ...active, query: token.slice(1), end: caret };
    }
  }
  const command = /^\/(\S*)$/.exec(before);
  if (command) return { kind: "command", query: command[1]!, start: 0, end: caret };
  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mention) return { kind: "mention", query: mention[2]!, start: caret - mention[2]!.length - 1, end: caret };
  return null;
}

type Suggestion = { key: string; kind: "command" | "file" | MentionKind; label: string; detail: string; insert: string; path?: string; isDirectory?: boolean };

const targetCache = new Map<string, { at: number; targets: Promise<MentionTarget[]> }>();

function mentionTargets(agentId: string, cwd: string): Promise<MentionTarget[]> {
  const key = `${agentId}\n${cwd}`;
  for (const [entry, value] of targetCache) if (Date.now() - value.at >= 30_000) targetCache.delete(entry);
  const cached = targetCache.get(key);
  if (cached) return cached.targets;
  const targets: Promise<MentionTarget[]> = client()
    .request("agents.mentions", { agentId, cwd })
    .then((result) => result.targets)
    .catch(() => {
      if (targetCache.get(key)?.targets === targets) targetCache.delete(key);
      return [];
    });
  targetCache.set(key, { at: Date.now(), targets });
  return targets;
}

function rankTargets(targets: MentionTarget[], query: string, limit: number) {
  return targets
    .map((target) => {
      const name = target.name.toLowerCase();
      const at = name.indexOf(query);
      return { target, rank: at < 0 ? -1 : at === 0 || name.includes(`:${query}`) ? 0 : 1 + at };
    })
    .filter((hit) => hit.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.target.name.localeCompare(b.target.name))
    .slice(0, limit)
    .map((hit) => hit.target);
}

const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;

function isImageFile(file: File) {
  return file.type.startsWith("image/") || (file.type === "" && IMAGE_NAME.test(file.name));
}

/** Mounted composers by draft key; the newest one for a key takes inserted blocks. */
const blockInserters = new Map<string, ((block: string) => void)[]>();

/** Puts a block such as a quote into a composer at its caret and focuses it, or at the end of the
 * stored draft when that composer is not on screen. */
export function insertComposerBlock(draftKey: string, block: string) {
  const insert = blockInserters.get(draftKey)?.at(-1);
  if (insert) {
    insert(block);
    return;
  }
  actions.updateDraft(draftKey, (current) => ({
    ...current,
    text: insertBlock(current.text, current.text.length, current.text.length, block).text,
  }));
}
const PENDING_FOCUS_TTL_MS = 5_000;
let pendingFocus: { key: string; expiresAt: number } | null = null;

/** Focuses the composer for `draftKey` once mounted, placing the caret at the end. */
export function focusComposer(draftKey: string) {
  pendingFocus = { key: draftKey, expiresAt: Date.now() + PENDING_FOCUS_TTL_MS };
  requestAnimationFrame(() => {
    if (!pendingFocus || pendingFocus.key !== draftKey || Date.now() > pendingFocus.expiresAt) return;
    const area = document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${CSS.escape(draftKey)}"]`);
    if (area && !area.disabled) {
      pendingFocus = null;
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    }
  });
}

/** Appends a `@path` file mention to a thread composer and focuses it. */
export function mentionComposerPath(draftKey: string, path: string) {
  actions.updateDraft(draftKey, (current) => {
    const separator = current.text === "" || /\s$/.test(current.text) ? "" : " ";
    return {
      ...current,
      text: `${current.text}${separator}@${path} `,
      mentioned: current.mentioned.includes(path) ? current.mentioned : [...current.mentioned, path],
    };
  });
  focusComposer(draftKey);
}
export interface ComposerProps {
  draftKey: string;
  agentName: string;
  cwd: string | null;
  options: ConfigOption[];
  defaultOptions?: Record<string, string>;
  commands: SlashCommand[];
  onDiscoverCommands?: () => void;
  nativeThreadId?: string;
  conversation?: ThreadSummary;
  switchingHarness?: boolean;
  pickerAgents?: AgentInfo[];
  onAgentChange?: (id:string)=>void;
  pickerDisabled?: boolean;
  pickerLoading?: boolean;
  pickerRefreshing?: boolean;
  onRefreshOptions?: () => void;
  onOptionChange: (optionId: string, value: string) => void;
  nativeOutgoing?: boolean;
  onSubmit: (content: ContentBlock[]) => Promise<void>;
  onStop?: () => void;
  queue?: QueuedMessage[];
  onCancelQueued?: (queueId: string) => void;
  running?: boolean;
  midTurnInput?: boolean;
  imageInput: boolean;
  readOnly?: boolean;
  sendBlocked?: string | null;
  placeholder: string;
  leading?: ReactNode;
  switchHint?: string;
  pickerError?: string;
  agent?: AgentInfo | null;
  usage?: ThreadUsage | null;
  autoFocus?: boolean;
}

export function Composer(props: ComposerProps) {
  const t = useT();
  const { text: draft, attachments, mentioned } = useStore((s) => s.drafts[props.draftKey] ?? emptyDraft);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const codex=props.agent?.id==="codex";
  const [modelMenu,setModelMenu]=useState(false);
  const [modelSearch,setModelSearch]=useState("");
  const [commandResult,setCommandResult]=useState("");
  const [forkPicker, setForkPicker] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  const forkThread = useStore(s => forkPicker && props.nativeThreadId ? s.open[props.nativeThreadId] : undefined);
  const forkPoints = forkThread?.items.flatMap(item => item.type === "turn_end" && item.turnId ? [item.turnId] : []) ?? [];
  const forkPrompts = new Map(forkThread?.items.flatMap(item => item.type === "user_message" && item.turnId ? [[item.turnId, queuedPreview(item.content)] as const] : []));
  const [feedback,setFeedback]=useState<{threadId:string;reason:string}|null>(null);
  const [feedbackBusy,setFeedbackBusy]=useState(false);
  useEffect(()=>{setFeedback(null);setCommandResult("");setForkPicker(false);},[props.nativeThreadId,props.agent?.id,props.draftKey]);
  useEffect(()=>{setModelMenu(false);setModelSearch("");setTrigger(null);},[props.draftKey]);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const [fileSearch, setFileSearch] = useState<{ cwd: string; query: string; result: FsFindResult } | null>(null);
  const files = fileSearch && fileSearch.cwd === props.cwd && fileSearch.query === trigger?.query ? fileSearch.result : undefined;
  const findingFiles = trigger?.kind === "mention" && !!props.cwd && !files;
  const [targets, setTargets] = useState<{ key: string; list: MentionTarget[] }>({ key: "", list: [] });
  const [localSending, setSending] = useState(false);
  const outgoingSending = useStore((s) => isSending(s, props.draftKey));
  const sending = localSending || outgoingSending;
  const canTakeBack = useStore((s) => s.connection === "open" && isSending(s, props.draftKey) && !!shownOutgoing(s, props.draftKey));
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const triggerCaretRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<{ draftKey: string; start: number; end: number } | null>(null);

  const setDraft = (text: string) => actions.updateDraft(props.draftKey, (current) => ({ ...current, text }));
  /** Attaches the images that still fit in one message and returns the ones that do not. */
  const appendAttachments = <T extends Omit<DraftAttachment, "id">>(images: T[]) => {
    let total = (useStore.getState().drafts[props.draftKey]?.attachments ?? []).reduce((sum, image) => sum + image.size, 0);
    const added: DraftAttachment[] = [];
    const rejected: T[] = [];
    for (const image of images) {
      if (image.size > MAX_IMAGE_BYTES || total + image.size > MAX_MESSAGE_IMAGE_BYTES) {
        rejected.push(image);
        continue;
      }
      total += image.size;
      added.push({ ...image, id: nextAttachmentId() });
    }
    if (added.length) {
      actions.updateDraft(props.draftKey, (current) => ({ ...current, attachments: [...current.attachments, ...added] }));
      actions.uploadAttachments(added);
    }
    return rejected;
  };

  const connection = useStore((s) => s.connection);
  useEffect(() => {
    for (const attachment of attachments) void actions.loadAttachment(attachment);
  }, [attachments, connection]);

  useEffect(() => {
    caretRef.current = null;
  }, [props.draftKey]);

  /** The live selection while the box has focus, else the one it had last, else the end. */
  const caretIn = (current: string) => {
    const area = textareaRef.current;
    if (area && document.activeElement === area) return { start: area.selectionStart, end: area.selectionEnd };
    const remembered = caretRef.current?.draftKey === props.draftKey ? caretRef.current : null;
    const start = Math.min(current.length, remembered?.start ?? current.length);
    return { start, end: Math.min(current.length, Math.max(start, remembered?.end ?? start)) };
  };

  const insertBlockAtCaret = (block: string) => {
    const current = useStore.getState().drafts[props.draftKey]?.text ?? "";
    const { start, end } = caretIn(current);
    const { text, caret } = insertBlock(current, start, end, block);
    setDraft(text);
    caretRef.current = { draftKey: props.draftKey, start: caret, end: caret };
    const area = textareaRef.current;
    if (!area || area.disabled) return;
    area.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (document.activeElement === area) area.setSelectionRange(caret, caret);
    });
  };
  const insertBlockRef = useRef(insertBlockAtCaret);
  insertBlockRef.current = insertBlockAtCaret;

  useEffect(() => {
    const key = props.draftKey;
    const insert = (block: string) => insertBlockRef.current(block);
    blockInserters.set(key, [...(blockInserters.get(key) ?? []), insert]);
    return () => {
      const rest = (blockInserters.get(key) ?? []).filter((entry) => entry !== insert);
      if (rest.length) blockInserters.set(key, rest);
      else blockInserters.delete(key);
    };
  }, [props.draftKey]);
  useLayoutEffect(() => {
    const area = textareaRef.current;
    if (!area) return;
    const parent = area.parentElement;
    const prevMin = parent?.style.minHeight ?? "";
    if (parent && parent.offsetHeight > 0) parent.style.minHeight = `${parent.offsetHeight}px`;
    area.style.height = "0px";
    area.style.height = `${area.scrollHeight}px`;
    if (parent) parent.style.minHeight = prevMin;
  }, [draft]);

  useEffect(() => {
    if (pendingFocus?.key === props.draftKey && !props.readOnly) {
      if (Date.now() > pendingFocus.expiresAt) {
        pendingFocus = null;
      } else {
        const key = props.draftKey;
        const frame = requestAnimationFrame(() => {
          if (!pendingFocus || pendingFocus.key !== key || Date.now() > pendingFocus.expiresAt) return;
          const area = textareaRef.current;
          if (area && !area.disabled) {
            pendingFocus = null;
            area.focus();
            area.setSelectionRange(area.value.length, area.value.length);
          }
        });
        return () => cancelAnimationFrame(frame);
      }
    }
    const idle = !document.activeElement || document.activeElement === document.body;
    if (props.autoFocus && idle && matchMedia("(pointer: fine)").matches) textareaRef.current?.focus();
  }, [props.autoFocus, props.draftKey, props.readOnly]);

  useEffect(() => {
    if (trigger?.kind !== "mention" || !props.cwd) return;
    const { cwd } = props;
    const { query } = trigger;
    let current = true;
    const handle = setTimeout(() => {
      client()
        .request("fs.find", { cwd, query, limit: 30 })
        .catch(() => ({ paths: [], directories: [] }))
        .then((result) => {
          if (current) setFileSearch({ cwd, query, result });
        });
    }, 80);
    return () => {
      current = false;
      clearTimeout(handle);
    };
  }, [trigger?.kind, trigger?.query, props.cwd]);

  const agentId = props.agent?.id ?? null;
  const canTarget = !!agentId && !!props.agent?.capabilities.mentionTargets && !!props.cwd && !props.readOnly;
  const targetKey = canTarget ? `${agentId}\n${props.cwd}` : "";
  const targetsOpen = canTarget && trigger?.kind === "mention";
  useEffect(() => {
    if (!targetsOpen || !agentId || !props.cwd) return;
    let current = true;
    const key = `${agentId}\n${props.cwd}`;
    void mentionTargets(agentId, props.cwd).then((list) => {
      if (current) setTargets({ key, list });
    });
    return () => {
      current = false;
    };
  }, [targetsOpen, agentId, props.cwd]);

  const availableCommands = useMemo((): SlashCommand[] => {
    const native: SlashCommand[] = codex ? [
      { name: "model", description: "Switch the model for this conversation", inputHint: null },
      { name: "goal", description: "Set, show, pause, resume or clear a native Codex goal", inputHint: null },
      { name: "feedback", description: "Send this conversation and logs to OpenAI after confirmation", inputHint: null },
      { name: "usage-limits", description: "Show current Codex account usage limits", inputHint: null },
    ] : [];
    if (props.nativeThreadId && codex) {
      native.push(
        { name: "plan", description: "Toggle Plan mode", inputHint: null },
        { name: "diff", description: "Show working tree changes", inputHint: null },
      );
    }
    if (props.nativeThreadId && (codex || props.agent?.id === "pi") && props.agent?.capabilities.fork.whole) {
      native.push({ name: "fork", description: "Fork the current conversation", inputHint: null });
      if (!codex) native.push({ name: "clone", description: "Copy the current Pi conversation", inputHint: null });
    }
    if (props.nativeThreadId && props.agent?.capabilities.manualCompaction && !props.commands.some((c) => c.name === "compact")) {
      native.push({ name: "compact", description: "Compact the current conversation context", inputHint: null });
    }
    const status: SlashCommand[] = props.conversation ? [{ name: "status", description: t("command.status"), inputHint: null }] : [];
    const commands = props.readOnly
      ? status
      : [
          ...native,
          ...props.commands.map((c) => ({ ...c, name: codex && c.inputHint === "Native Codex skill" ? "skill:" + c.name : c.name })),
          ...status,
        ];
    return [...new Map(commands.map((c) => [c.name, c])).values()];
  }, [props.commands, props.conversation, props.nativeThreadId, props.agent, props.readOnly, codex, t]);

  const suggestions = useMemo((): Suggestion[] => {
    if (!trigger) return [];
    if (trigger.kind === "command") {
      const query = trigger.query.toLowerCase();
      return availableCommands
        .filter((command) => command.name.toLowerCase().includes(query))
        .map((command) => ({ key: command.name, kind: "command", label: `/${command.name}`, detail: command.description ?? command.inputHint ?? "", insert: `/${command.name} ` }));
    }
    const query = trigger.query.toLowerCase();
    const available = targets.key === targetKey ? targets.list : [];
    const skills = query.includes("/") ? [] : rankTargets(available, query, query ? 30 : 6).map(
      (target): Suggestion => ({
        key: `${target.kind}:${target.insert}`,
        kind: target.kind,
        label: target.name,
        detail: target.description ?? "",
        insert: `${target.insert} `,
      }),
    );
    const mentionOrder: Record<MentionKind, number> = { skill: 0, plugin: 1, app: 2 };
    const directories = new Set(files?.directories);
    return [
      ...skills.sort((a, b) => mentionOrder[a.kind as MentionKind] - mentionOrder[b.kind as MentionKind]),
      ...(files?.paths ?? []).map((path): Suggestion => ({
        key: `file:${path}`, kind: "file", label: basename(path), detail: path,
        insert: `@${path}${directories.has(path) ? "/" : " "}`, path, isDirectory: directories.has(path),
      })),
    ];
  }, [trigger, availableCommands, files, targets, targetKey]);
  const highlight = Math.max(0, suggestions.findIndex((suggestion) => suggestion.key === highlightKey));

  useEffect(() => {
    suggestionsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [highlight, suggestions]);

  const updateTrigger = (text: string, caret: number) => {
    triggerCaretRef.current = caret;
    const next = findTrigger(text, caret, trigger);
    if (next?.kind === "mention") {
      const completed = mentioned.some((path) => {
        const end = next.start + path.length + 1;
        return next.end <= end && text.startsWith(`@${path}`, next.start) && !/\S/.test(text.charAt(end));
      });
      if (completed) {
        setTrigger(null);
        return;
      }
      if (trigger?.kind === "mention" && trigger.start === next.start) {
        next.cancelEnd = Math.max(next.end, (trigger.cancelEnd ?? trigger.end) + text.length - draft.length);
      } else if (text === draft) {
        const suffix = /^[^\s@]*/.exec(text.slice(next.end))?.[0] ?? "";
        next.cancelEnd = next.end + suffix.length;
      }
    }
    setTrigger(next);
    if (next?.kind === "command" && trigger?.kind !== "command" && !props.commands.length) props.onDiscoverCommands?.();
    if (next?.kind !== trigger?.kind || next?.query !== trigger?.query) setHighlightKey(null);
  };

  const focusAtCaret = (caret: number) => {
    triggerCaretRef.current = caret;
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  };

  const accept = (index: number) => {
    const choice = suggestions[index];
    if (!trigger || !choice) return;
    if(codex && trigger.kind==="command" && choice.key==="model"){
      setModelSearch("");setModelMenu(true);setTrigger(null);setDraft(draft.slice(trigger.end));return;
    }
    const insert = choice.insert;
    const next = draft.slice(0, trigger.start) + insert + draft.slice(trigger.end);
    const caret = trigger.start + insert.length;
    if (choice.isDirectory) {
      const directory = `${choice.path}/`;
      setDraft(next);
      setTrigger({ kind: "mention", start: trigger.start, end: caret, query: directory, directory });
      setHighlightKey(null);
    } else {
      actions.updateDraft(props.draftKey, (current) => ({
        ...current,
        text: next,
        mentioned: choice.path && !current.mentioned.includes(choice.path)
          ? [...current.mentioned, choice.path]
          : current.mentioned,
      }));
      setTrigger(null);
    }
    focusAtCaret(caret);
  };

  const openTrigger = (next: string, caret: number) => {
    setDraft(next);
    const found = findTrigger(next, caret);
    setTrigger(found);
    if (found?.kind === "command" && !props.commands.length) props.onDiscoverCommands?.();
    setHighlightKey(null);
    focusAtCaret(caret);
  };

  const startMention = () => {
    const area = textareaRef.current;
    const start = area ? area.selectionStart : draft.length;
    const end = area ? area.selectionEnd : draft.length;
    const before = draft.slice(0, start);
    const insert = before.length > 0 && !/\s$/.test(before) ? " @" : "@";
    openTrigger(before + insert + draft.slice(end), start + insert.length);
  };

  const startCommand = () => {
    const existing = /^\/\S*/.exec(draft)?.[0];
    if (existing) openTrigger(draft, existing.length);
    else openTrigger(`/${draft}`, 1);
  };

  const mentionPaths = (paths: string[]) => {
    if (paths.length === 0) return;
    actions.updateDraft(props.draftKey, (current) => {
      const separator = current.text === "" || /\s$/.test(current.text) ? "" : " ";
      return {
        ...current,
        text: `${current.text}${separator}${paths.map((path) => `@${path}`).join(" ")} `,
        mentioned: [...new Set([...current.mentioned, ...paths])],
      };
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const addPaths = async (paths: string[]) => {
    const images = props.imageInput ? paths.filter((path) => IMAGE_NAME.test(path)) : [];
    let tooLarge = false;
    const handled = new Set<string>();
    const added = await Promise.all(
      images.map(async (path) => {
        try {
          const { id, mimeType, sizeBytes } = await addAttachment(path);
          handled.add(path);
          return [{ mimeType, size: sizeBytes, ref: id, url: "" }];
        } catch (error) {
          if (error instanceof AttachmentError && error.reason === "tooLarge") {
            handled.add(path);
            tooLarge = true;
          }
          return [];
        }
      }),
    );
    const rejected = appendAttachments(added.flat());
    for (const { ref } of rejected) void removeAttachment(ref).catch(() => undefined);
    if (tooLarge || rejected.length) toast.error(t("composer.imageTooLarge"));
    mentionPaths(paths.filter((path) => !handled.has(path)));
  };

  const attach = () => {
    if (getDesktopChrome().chrome === "web") {
      fileInputRef.current?.click();
      return;
    }
    void pickSystemFiles().then((paths) => addPaths(paths));
  };

  const addPathsRef = useRef(addPaths);
  addPathsRef.current = addPaths;
  useEffect(() => {
    if (props.readOnly) return;
    return (
      listenFileDrops((event) => {
        if (event.kind === "drop") {
          setDragging(false);
          void addPathsRef.current(event.paths);
        } else {
          setDragging(event.kind === "over");
        }
      }) ?? undefined
    );
  }, [props.readOnly]);

  const addFiles = (list: FileList | File[]) => {
    if (isSending(useStore.getState(), props.draftKey)) return;
    const all = [...list];
    const images = all.filter(isImageFile);
    if (images.length < all.length) toast.info(t("composer.filesNeedDesktop"));
    if (images.length === 0) return;
    if (!props.imageInput) {
      toast.info(t("composer.noImages", { agent: props.agentName }));
      return;
    }
    const supported = images.filter((file) => file.type === "" || IMAGE_TYPES.includes(file.type));
    if (supported.length < images.length) toast.error(t("composer.imageType"));
    const rejected = appendAttachments(supported.map((file) => ({
      mimeType: file.type,
      size: file.size,
      blob: file,
      url: URL.createObjectURL(file),
    })));
    for (const { url } of rejected) URL.revokeObjectURL(url);
    if (rejected.length) toast.error(t("composer.imageTooLarge"));
  };

  const hasContent = draft.trim().length > 0 || attachments.length > 0;
  const statusCommand = !!props.conversation && draft.trim() === "/status";
  const canSend = hasContent && !sending && (statusCommand || (!props.readOnly && !props.sendBlocked));
  const unconfirmed = useStore((s) => !!s.unconfirmedDrafts[props.draftKey]);
  const draftNotice = useStore((s) => s.draftNotices[props.draftKey]);
  const knownCommands = useMemo(() => [...availableCommands, ...props.commands], [availableCommands, props.commands]);
  const unknownCommand = props.readOnly ? null : unlistedCommand(draft, knownCommands, attachments.length);
  const completingCommand = trigger?.kind === "command" && suggestions.length > 0 &&
    !suggestions.some((item) => item.label.toLowerCase() === "/" + unknownCommand?.toLowerCase());

  const submit = async () => {
    if (!canSend) return;
    const text = draft;
    if (props.nativeOutgoing && !text.trimStart().startsWith("/")) {
      await actions.sendDraft(props.draftKey, props.onSubmit);
      return;
    }
    setSending(true);
    try {
      const send = async () => {
        const images = await Promise.all(
          attachments.map(async (image) => attachmentBlock(await actions.uploadAttachment(image), image.mimeType)),
        );
        const content: ContentBlock[] = [];
        if (text.trim()) content.push({ type: "text", text });
        content.push(...images);
        for (const path of mentioned) if (text.includes(`@${path}`)) content.push({ type: "file", path, name: basename(path) });
        await props.onSubmit(content);
      };
      const compact = props.agent?.capabilities.manualCompaction
        ? /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim())
        : null;
      const match=codex? /^\/(model|usage-limits|goal|feedback)(?:\s+([\s\S]*))?$/.exec(text.trim()):null;
      const command = text.trim();
      if (statusCommand && props.conversation) {
        if (attachments.length || mentioned.length) throw new Error("Native commands do not accept attachments");
        const session = props.conversation;
        const used = props.usage?.lastTurn?.contextUsed;
        const contextWindow = props.usage?.lastTurn?.contextWindow;
        const limits = rateLimitSource(props.usage, props.switchingHarness ? undefined : props.agent).limits;
        setCommandResult([
          [session.agentId, session.model].filter(Boolean).join(" · "),
          session.nativeId,
          session.cwd,
          t(session.status === "idle" ? "command.idle" : `status.${session.status}`),
          used != null && contextWindow ? t("composer.contextUsed", { n: Math.round(Math.min(100, 100 * used / contextWindow)) }) : null,
          ...limits.map(limit => `${limit.label} · ${t("usage.used", { n: Math.round(limit.usedPercent) })}`),
        ].filter(Boolean).join("\n"));
      } else if (props.nativeThreadId && codex && command === "/diff") {
        if (attachments.length || mentioned.length) throw new Error("Native commands do not accept attachments");
        actions.openChangesDrawer();
      } else if (props.nativeThreadId && codex && command === "/plan") {
        if (attachments.length || mentioned.length) throw new Error("Native commands do not accept attachments");
        if (props.running) throw new Error(t("command.waitForTurn"));
        const mode = props.options.find(option => option.id === "mode");
        const value = mode?.currentValue === "plan" ? "default" : "plan";
        if (!mode?.choices.some(choice => choice.value === value)) throw new Error(t("command.planUnavailable"));
        if (!await actions.setOption(props.nativeThreadId, mode.id, value)) return;
      } else if (props.nativeThreadId && props.agent?.capabilities.fork.whole && (
        (codex && command === "/fork") || (props.agent.id === "pi" && (command === "/fork" || command === "/clone"))
      )) {
        if (attachments.length || mentioned.length) throw new Error("Native commands do not accept attachments");
        if (props.running) throw new Error(t("command.waitForTurn"));
        if (props.agent.id === "pi" && command === "/fork") setForkPicker(true);
        else if (!await actions.forkThread(props.nativeThreadId)) return;
      } else if (compact) {
        if (!props.nativeThreadId) throw new Error("Open an existing conversation before compacting");
        if (attachments.length || mentioned.length) throw new Error("Native commands do not accept attachments");
        await client().request("threads.compact", { threadId: props.nativeThreadId, instructions: (compact[1] ?? "").trim() });
      } else if(match){
        const command=match[1]!, argument=(match[2]??"").trim();
        if(attachments.length || mentioned.length)throw new Error("Native commands do not accept attachments");
        if(command==="model"){
          setModelSearch(argument);setModelMenu(true);setTrigger(null);
        }else if(command==="usage-limits"){
          const limits=await client().request("agents.codexUsageLimits",{});
          setCommandResult(limits.length?limits.map(l=>l.label+": "+Math.round(l.usedPercent)+"% used"+(l.resetsAt?" · resets "+new Date(l.resetsAt).toLocaleString():"")).join("\n"):"No usage limits returned");
        }else if(command==="feedback"){
          if(!props.nativeThreadId)throw new Error("Open an existing active Codex conversation before sending feedback");
          setFeedback({threadId:props.nativeThreadId,reason:argument});
        }else if(props.nativeThreadId){
          const result=await client().request("threads.codexCommand",{threadId:props.nativeThreadId,command:"goal",argument});
          setCommandResult(result.goal?result.goal.status+" · "+result.goal.objective+" · "+result.goal.tokensUsed+" tokens":"No goal is set.");
        }else{
          if(props.switchingHarness)throw new Error("Finish switching to Codex with a normal message first");
          if(!argument||["show","status","pause","resume","clear"].includes(argument))throw new Error("Start a new goal with /goal <objective>");
          await send();
        }
      }else await send();
      actions.updateDraft(props.draftKey, (current) => {
        const keptAttachments = current.attachments.filter(({ id }) => !attachments.some((sent) => sent.id === id));
        if (current.text === text) {
          if (caretRef.current?.draftKey === props.draftKey) {
            caretRef.current = { draftKey: props.draftKey, start: 0, end: 0 };
          }
          return { ...current, text: "", attachments: keptAttachments, mentioned: [] };
        }
        if (text && current.text.startsWith(text)) {
          const remainder = current.text.slice(text.length).replace(/^\s+/, "");
          const removed = current.text.length - remainder.length;
          if (caretRef.current?.draftKey === props.draftKey) {
            const start = Math.max(0, caretRef.current.start - removed);
            const end = Math.max(start, caretRef.current.end - removed);
            caretRef.current = { draftKey: props.draftKey, start, end };
          }
          return { ...current, text: remainder, attachments: keptAttachments, mentioned: [] };
        }
        return { ...current, attachments: keptAttachments };
      });
    } catch (error) {
      toast.error(attachmentErrorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const showStop = !!props.running && !!props.onStop;
  const canMention = Boolean(props.cwd) && !props.readOnly;
  const canCommand = !props.readOnly || !!props.conversation;

  function queuedPreview(content: ContentBlock[]) {
    const text = content
      .map((block) => (block.type === "text" ? block.text : block.type === "image" ? `[${t("item.image")}]` : `@${block.name ?? block.path}`))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return text || "…";
  }

  return (
    <div className="mx-auto w-full max-w-(--chat-content-max-width)">
      {unconfirmed && hasContent && !props.readOnly ? (
        <div
          role="alert"
          className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-surface/70 px-2.5 py-1.5 text-xs text-foreground"
        >
          <AlertTriangleIcon className="size-3.5 shrink-0 text-warning-foreground" />
          <span className="min-w-0 flex-1">{t("composer.deliveryUnknown")}</span>
          <button
            type="button"
            disabled={sending || !!props.sendBlocked}
            onClick={() => {
              actions.confirmVerbatimResend(props.draftKey);
              void submit();
            }}
            className="shrink-0 cursor-pointer rounded-md border border-border/80 bg-background/80 px-2 py-0.5 font-medium text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            {t("composer.resendAnyway")}
          </button>
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={() => actions.dismissUnconfirmedDraft(props.draftKey)}
            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}
      {unknownCommand && !completingCommand ? (
        <div role="status" className="mb-1.5 flex items-center gap-2 rounded-lg border border-border/70 bg-card/75 px-2.5 py-1 text-xs text-muted-foreground">
          <InfoIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {t("composer.unlistedCommand", { command: `/${unknownCommand}`, agent: props.agentName })}
          </span>
        </div>
      ) : null}
      {draftNotice && !props.readOnly ? (
        <div role="status" className="mb-1.5 flex items-center gap-2 rounded-lg border border-border/70 bg-card/75 px-2.5 py-1 text-xs text-muted-foreground">
          <InfoIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{t(draftNotice === "notKept" ? "composer.draftNotKept" : "composer.draftImagesLost")}</span>
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={() => actions.dismissDraftNotice(props.draftKey)}
            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ) : null}
      {props.queue && props.queue.length > 0 ? (
        <div className="mb-1.5 flex flex-col gap-1 px-1">
          {props.queue.map((entry) => (
            <div
              key={entry.id}
              className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/75 px-2.5 py-1 text-xs text-muted-foreground"
            >
              <span className={cn("shrink-0 font-medium text-foreground/80", entry.id.startsWith("q-uncertain:") && "text-warning-foreground")} title={entry.id.startsWith("q-uncertain:") ? t("composer.queuedUnknownHint") : undefined}>
                {t(entry.id.startsWith("q-uncertain:") ? "composer.queuedUnknown" : props.running || !entry.id.startsWith("q:") ? "composer.queued" : "composer.queueHeld")}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{queuedPreview(entry.content)}</span>
                {entry.id.startsWith("q-uncertain:") ? <span className="block wrap-anywhere text-warning-foreground">{t("composer.queuedUnknownHint")}</span> : null}
              </span>
              {props.onCancelQueued && (entry.id.startsWith("q:") || entry.id.startsWith("q-uncertain:")) ? (
                <Tip label={t(entry.id.startsWith("q-uncertain:") ? "composer.queuedUnknownHint" : "composer.editQueued")}>
                  <button
                    type="button"
                    aria-label={t(entry.id.startsWith("q-uncertain:") ? "composer.queuedUnknownHint" : "composer.cancelQueued")}
                    onClick={() => props.onCancelQueued?.(entry.id)}
                    className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                </Tip>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      <div
        className={cn(
          "@container relative isolate w-full rounded-2xl border border-(--composer-outline) bg-card/90 shadow-composer backdrop-blur-[var(--glass-blur)] transition-colors dark:bg-surface-raised/90 dark:shadow-[inset_0_1px_var(--composer-highlight),0_14px_32px_-18px_rgb(0_0_0/75%)]",
          dragging && "border-primary/60 ring-2 ring-primary/20",
        )}
        onDragOver={(event) => {
          if ([...event.dataTransfer.items].some((item) => item.kind === "file")) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void addFiles(event.dataTransfer.files);
        }}
      >
        {feedback ? <div className="mx-3 mt-2 rounded-md border p-2 text-sm">
          <p>Upload this Codex conversation and logs to OpenAI? Logs may contain project information or sensitive data.</p>
          <div className="mt-2 flex gap-3"><button type="button" disabled={feedbackBusy} onClick={()=>setFeedback(null)}>Cancel</button>
          <button type="button" disabled={feedbackBusy} className="font-medium text-destructive" onClick={async()=>{setFeedbackBusy(true);try{const r=await client().request("threads.codexCommand",{threadId:feedback.threadId,command:"feedback",argument:feedback.reason,confirmed:true});setCommandResult("Feedback uploaded"+(r.feedbackId?" · "+r.feedbackId:""));setFeedback(null);}catch(error){toast.error(errorMessage(error));}finally{setFeedbackBusy(false);}}}>Confirm upload</button></div>
        </div>:null}
        {commandResult?<div className="mx-3 mt-2 flex items-start gap-2 rounded-md border p-2 text-xs"><span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{commandResult}</span><button type="button" aria-label="Dismiss command result" onClick={()=>setCommandResult("")}><XIcon className="size-3.5"/></button></div>:null}
        <Dialog open={forkPicker} onOpenChange={open => { if (!forkBusy) setForkPicker(open); }}>
          <DialogPopup className="p-4">
            <DialogTitle>{t("thread.fork")}</DialogTitle>
            <DialogDescription>{t("command.forkAfterTurn")}</DialogDescription>
            <OverlayScrollArea className="mt-3 flex max-h-[50dvh] flex-col gap-1">
              {forkPoints.toReversed().map(turnId => (
                <Button key={turnId} variant="ghost-muted" className="min-w-0 justify-start" disabled={forkBusy} onClick={async () => {
                  if (!props.nativeThreadId) return;
                  setForkBusy(true);
                  try {
                    if (await actions.forkThread(props.nativeThreadId, turnId)) setForkPicker(false);
                  } finally { setForkBusy(false); }
                }}><span className="truncate">{forkPrompts.get(turnId) || t("item.forkFromHere")}</span></Button>
              ))}
              {forkThread?.hasMore && props.nativeThreadId ? (
                <Button variant="ghost-muted" disabled={forkBusy || forkThread.loadingOlder} onClick={() => void actions.loadOlder(props.nativeThreadId!)}>
                  {t(forkThread.loadingOlder ? "thread.loadingOlder" : "thread.loadOlder")}
                </Button>
              ) : null}
              {!forkPoints.length && !forkThread?.hasMore ? <p className="text-sm text-muted-foreground">{t("command.noForkTurns")}</p> : null}
            </OverlayScrollArea>
          </DialogPopup>
        </Dialog>
        {trigger && (trigger.kind === "mention" || suggestions.length > 0) ? (
          <div className="dropdown-glass absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-xl shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)]">
            <OverlayScrollArea ref={suggestionsRef} key={trigger.query} className="max-h-64 p-1" role="listbox" aria-busy={findingFiles}
              onScrollbarPointerDown={(event) => event.preventDefault()}>
              {suggestions.length === 0 ? (
                <div className="px-2 py-1.5 text-sm text-muted-foreground">
                  {t(findingFiles ? "common.loading" : "composer.noFiles")}
                </div>
              ) : (
                suggestions.map((suggestion, index) => (
                  <Fragment key={suggestion.key}>
                    {index === 0 || suggestions[index - 1]!.kind !== suggestion.kind ? (
                      <div role="presentation" className={cn("px-2 pb-1 text-xs font-medium text-muted-foreground", index === 0 ? "pt-1" : "pt-2")}>
                        {suggestion.kind === "command" ? t("composer.commands") : suggestion.kind === "skill" ? t("composer.skills") : suggestion.kind === "plugin" ? t("composer.plugins") : suggestion.kind === "app" ? t("composer.apps") : t("composer.files")}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={index === highlight}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseMove={() => setHighlightKey(suggestion.key)}
                      onClick={() => accept(index)}
                      className={cn("flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm", index === highlight && "bg-accent")}
                    >
                      {suggestion.kind === "command" ? null : suggestion.kind === "skill" ? (
                        <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : suggestion.kind === "plugin" ? (
                        <PuzzleIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : suggestion.kind === "app" ? (
                        <AppWindowIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : suggestion.isDirectory ? (
                        <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className={cn("min-w-0 truncate font-medium", suggestion.kind === "command" && "shrink-0 font-mono text-[13px]")}>{suggestion.label}{suggestion.isDirectory ? "/" : ""}</span>
                      <span className="min-w-0 truncate text-xs text-muted-foreground">{suggestion.detail}</span>
                    </button>
                  </Fragment>
                ))
              )}
            </OverlayScrollArea>
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {attachments.map((attachment) => (
              <div key={attachment.id} className="group/attachment relative">
                {attachment.url ? (
                  <button
                    type="button"
                    aria-label={t("image.expand")}
                    aria-busy={!attachment.ref}
                    onClick={() => actions.openLightbox({ src: attachment.url, alt: t("item.image") })}
                    className="block cursor-zoom-in rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <img src={attachment.url} alt="" className={cn("size-14 rounded-lg border object-cover", !attachment.ref && "opacity-60")} />
                  </button>
                ) : (
                  <div role="img" aria-label={t("item.image")} className="size-14 rounded-lg border bg-muted" />
                )}
                <button
                  type="button"
                  aria-label={t("composer.removeAttachment")}
                  onClick={() => actions.updateDraft(props.draftKey, (current) => ({
                    ...current,
                    attachments: current.attachments.filter((item) => item.id !== attachment.id),
                  }))}
                  className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border bg-popover text-muted-foreground shadow-sm hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          data-composer={props.draftKey}
          value={draft}
          rows={1}
          disabled={props.readOnly && !props.conversation}
          readOnly={outgoingSending}
          placeholder={props.placeholder}
          onChange={(event) => {
            caretRef.current = {
              draftKey: props.draftKey,
              start: event.target.selectionStart,
              end: event.target.selectionEnd,
            };
            setDraft(event.target.value);
            updateTrigger(event.target.value, event.target.selectionStart);
          }}
          onSelect={(event) => {
            const { value, selectionStart } = event.currentTarget;
            if (document.activeElement === event.currentTarget) {
              caretRef.current = {
                draftKey: props.draftKey,
                start: selectionStart,
                end: event.currentTarget.selectionEnd,
              };
            }
            if (selectionStart !== triggerCaretRef.current) updateTrigger(value, selectionStart);
          }}
          onBlur={(event) => {
            caretRef.current = {
              draftKey: props.draftKey,
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            setTimeout(() => setTrigger(null), 120);
          }}
          onPaste={(event) => {
            if (outgoingSending) { event.preventDefault(); return; }
            const data = event.clipboardData;
            const fromFiles = [...data.files].filter(isImageFile);
            const images =
              fromFiles.length > 0
                ? fromFiles
                : [...data.items]
                    .map((item) => (item.kind === "file" && item.type.startsWith("image/") ? item.getAsFile() : null))
                    .filter((file): file is File => file !== null);
            if (images.length > 0) {
              event.preventDefault();
              void addFiles(images);
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && window.matchMedia("(pointer: coarse)").matches) return;
            if (trigger && suggestions.length > 0) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                setHighlightKey(suggestions[(highlight + delta + suggestions.length) % suggestions.length]!.key);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                accept(highlight);
                return;
              }
            }
            if (event.key === "Escape" && trigger) {
              event.preventDefault();
              setTrigger(null);
              if (trigger.kind === "mention") {
                const { start, end, cancelEnd } = trigger;
                setDraft(draft.slice(0, start) + draft.slice(cancelEnd ?? end));
                focusAtCaret(start);
              }
              return;
            }
            if (sendsMessage(event, usePrefs.getState().sendKey, draft)) {
              event.preventDefault();
              if (findingFiles || trigger?.directory) return;
              void submit();
            }
          }}
          className="block max-h-[calc(var(--verre-viewport-height,100dvh)*0.4)] min-h-[3.25rem] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-base leading-relaxed text-foreground outline-none placeholder:text-placeholder disabled:cursor-not-allowed sm:text-sm"
        />
        <div className="flex items-center gap-1.5 px-2 pt-1 pb-2">
          <div className={cn("flex min-w-0 flex-1 items-center gap-x-0.5 gap-y-1",props.pickerAgents||codex?"flex-nowrap":"flex-wrap")}>
            <Menu>
              <Tip label={t("composer.add")}>
                <MenuTrigger disabled={props.readOnly || outgoingSending} className={cn(composerControlClass, "px-1.5")} aria-label={t("composer.add")}>
                  <PlusIcon />
                </MenuTrigger>
              </Tip>
              <MenuPopup side="top" align="start" className="w-56" finalFocus={textareaRef}>
                <MenuItem disabled={props.readOnly} onClick={attach}>
                  <ImagePlusIcon />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{t("composer.attach")}</span>
                    {!props.imageInput ? <MenuItemHint>{t("composer.noImages", { agent: props.agentName })}</MenuItemHint> : null}
                  </span>
                </MenuItem>
                {canMention ? (
                  <MenuItem onClick={startMention}>
                    <FileIcon />
                    <span className="min-w-0 flex-1 truncate">{t("composer.mentionFile")}</span>
                    <kbd className="font-mono text-xs text-muted-foreground">@</kbd>
                  </MenuItem>
                ) : null}
                {canCommand ? (
                  <MenuItem onClick={startCommand}>
                    <SlashIcon />
                    <span className="min-w-0 flex-1 truncate">{t("composer.slashCommand")}</span>
                    <kbd className="font-mono text-xs text-muted-foreground">/</kbd>
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
            <div className="min-w-0 flex-1"/>
            <ComposerUsage agent={props.agent} usage={props.usage} modelId={props.options.find((option) => option.category === "model")?.currentValue} />
            <HarnessModelPicker agents={props.pickerAgents??(props.agent?[props.agent]:[])} agent={props.agent} agentName={props.agentName}
              options={props.options} defaults={props.defaultOptions} open={modelMenu} onOpenChange={setModelMenu}
              query={modelSearch} onQuery={setModelSearch} onAgentChange={props.onAgentChange} onOptionChange={props.onOptionChange}
              loading={props.pickerLoading} refreshing={props.pickerRefreshing} disabled={props.pickerDisabled||props.readOnly||outgoingSending} switching={props.switchingHarness}
              hint={props.switchHint} error={props.pickerError} onDiscover={props.onDiscoverCommands} onRefresh={props.onRefreshOptions} extra={props.leading}/>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept={IMAGE_TYPES.join(",")}
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) void addFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <div className="flex shrink-0 items-center gap-1.5">
            {canTakeBack ? (
              <button type="button" className="rounded-full p-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => void actions.cancelSend(props.draftKey)}>{t("composer.cancelSend")}</button>
            ) : null}
            {showStop ? (
              <Tip label={t("composer.stop")}>
                <button
                  type="button"
                  aria-label={t("composer.stop")}
                  onClick={props.onStop}
                  className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] transition-colors hover:bg-destructive sm:size-8"
                >
                  {stopIcon}
                </button>
              </Tip>
            ) : null}
            {!showStop || hasContent ? (
              <Tip label={props.sendBlocked ?? (props.running ? (props.midTurnInput ? t("composer.steer") : t("composer.queue")) : t("composer.send"))}>
                <button
                  type="button"
                  aria-label={t("composer.send")}
                  disabled={!canSend}
                  onClick={() => void submit()}
                  className="relative flex size-9 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs shadow-message-action/24 transition-all duration-150 enabled:cursor-pointer enabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] enabled:hover:scale-105 enabled:hover:bg-message-action-hover disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none sm:size-8"
                >
                  {sending ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                      <path d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </button>
              </Tip>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

const stopIcon = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <rect x="2" y="2" width="8" height="8" rx="1.5" />
  </svg>
);
