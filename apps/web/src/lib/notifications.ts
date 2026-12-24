import type { HandoffGroup } from "~/api/protocol";
import type { NotificationMode, NotificationSettings, Settings, ThreadSummary } from "~/api/types";
import { threadAttention } from "~/state/threadState";

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  mode: "notifications",
  onComplete: true,
  onInput: true,
  onError: true,
  backgroundOnly: true,
  badgeEnabled: true,
  badgeScope: "attention",
  badgeClear: "on_thread_open",
};

export function resolvedNotificationSettings(settings: Settings | null | undefined): NotificationSettings {
  const base = settings?.notifications;
  const mode: NotificationMode = settings?.notificationsEnabled === false && !base ? "off" : (base?.mode ?? "notifications");
  return { ...DEFAULT_NOTIFICATION_SETTINGS, ...base, mode };
}

export function hasPopup(mode: NotificationMode): boolean {
  return mode === "notifications" || mode === "notifications_and_sound";
}

export function hasSound(mode: NotificationMode): boolean {
  return mode === "sound" || mode === "notifications_and_sound";
}

export type NotificationKind = "complete" | "input" | "error";

const CHIME_NOTES: Record<NotificationKind, readonly [number, number]> = {
  complete: [523.25, 659.25],
  input: [587.33, 783.99],
  error: [392.0, 311.13],
};

const CHIME_LIFETIME_MS = 1000;
/** Time for a fresh start of each audio context tried. */
const START_BUDGETS_MS = [500, 400];
/** How long a sleeping output device, such as a Bluetooth headset, may hold a chime back. */
const DEVICE_WAKE_MS = 3000;
const lastRequestedAt: Partial<Record<NotificationKind, number>> = {};
let audioCtx: AudioContext | undefined;
let preparing: Promise<AudioContext | undefined> | undefined;
let warned = false;

function warnAudio(error: unknown) {
  if (!warned) console.warn("Verre notification audio", audioCtx?.state, error);
  warned = true;
}

async function discardAudio(ctx: AudioContext) {
  if (ctx === audioCtx) audioCtx = undefined;
  if (ctx.state !== "closed") await ctx.close();
}

function getAudioContext() {
  if (typeof window === "undefined" || !window.AudioContext) throw new Error("Web Audio unavailable");
  if (!audioCtx || audioCtx.state === "closed") audioCtx = new window.AudioContext();
  return audioCtx;
}

export function unlockNotificationAudio(): void {
  try {
    const ctx = getAudioContext();
    if (ctx.state !== "running") void ctx.resume().catch(warnAudio);
  } catch (error) {
    warnAudio(error);
  }
}

async function checkRendering(ctx: AudioContext, budget: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Audio start timed out")), budget);
  });
  try {
    if (ctx.state !== "running") await Promise.race([ctx.resume(), timeout]);
    if (ctx.state !== "running") throw new Error("Audio did not resume");
    // A running context can stall. Wait for one silent sample before queuing audible nodes.
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    source.connect(ctx.destination);
    try {
      const rendered = new Promise<void>((resolve) => { source.onended = () => resolve(); });
      source.start();
      await Promise.race([rendered, timeout]);
    } finally {
      source.onended = null;
      source.disconnect();
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Drops a chime its device has not begun to play, so that it cannot sound much later. */
function dropUnlessPlaying(ctx: AudioContext) {
  const stoppedAt = ctx.currentTime;
  setTimeout(() => {
    if (ctx.currentTime === stoppedAt) void discardAudio(ctx).catch(warnAudio);
  }, DEVICE_WAKE_MS);
}

async function prepareAudio(requestedAt: number) {
  for (const [attempt, budget] of START_BUDGETS_MS.entries()) {
    const remaining = requestedAt + CHIME_LIFETIME_MS - Date.now();
    if (remaining <= 0) break;
    const ctx = getAudioContext();
    try {
      await checkRendering(ctx, Math.min(remaining, budget));
      if (ctx.state !== "running") throw new Error("Audio interrupted during startup");
      return ctx;
    } catch (error) {
      warnAudio(error);
      if (attempt === START_BUDGETS_MS.length - 1 && ctx.state === "running") {
        dropUnlessPlaying(ctx);
        return ctx;
      }
      void discardAudio(ctx).catch(warnAudio);
    }
  }
}

export async function playNotificationChime(kind: NotificationKind): Promise<"scheduled" | "skipped" | "failed"> {
  const nowMs = Date.now();
  if (nowMs - (lastRequestedAt[kind] ?? -Infinity) < 400) return "skipped";
  lastRequestedAt[kind] = nowMs;
  let ctx: AudioContext | undefined;
  try {
    preparing ??= prepareAudio(nowMs).finally(() => { preparing = undefined; });
    ctx = await preparing;
    if (lastRequestedAt[kind] !== nowMs) return "skipped";
    if (!ctx) return "failed";
    if (Date.now() - nowMs > CHIME_LIFETIME_MS) return "skipped";
    if (ctx !== audioCtx || ctx.state !== "running") throw new Error("Audio unavailable before scheduling");
    const [first, second] = CHIME_NOTES[kind];
    const start = ctx.currentTime;
    for (const [index, freq] of [first, second].entries()) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t0 = start + index * 0.095;
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.075, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.21);
    }
    warned = false;
    return "scheduled";
  } catch (error) {
    warnAudio(error);
    if (ctx && ctx === audioCtx) void discardAudio(ctx).catch(warnAudio);
    return "failed";
  }
}

export function canonicalBadgeThreadId(threadId: string, handoffGroups?: Record<string, HandoffGroup>): string {
  if (!handoffGroups) return threadId;
  for (const group of Object.values(handoffGroups)) {
    if (group.anchor === threadId || group.members.includes(threadId)) return group.anchor;
  }
  return threadId;
}

export function computeBadgeCount(
  threads: Record<string, ThreadSummary>,
  unreadCompleted: Record<string, boolean>,
  settings: NotificationSettings,
  handoffGroups?: Record<string, HandoffGroup>,
): number {
  if (!settings.badgeEnabled) return 0;
  const counted = new Set<string>();
  for (const thread of Object.values(threads)) {
    if (thread.parent || thread.internal) continue;
    const key = canonicalBadgeThreadId(thread.id, handoffGroups);
    const anchor = threads[key];
    if (anchor?.parent || anchor?.internal) continue;
    if (threadAttention(thread) === "input" && !thread.archived && !anchor?.archived) counted.add(key);
    else if (
      settings.badgeScope === "attention" &&
      !thread.archived &&
      !anchor?.archived &&
      (unreadCompleted[thread.id] || unreadCompleted[key])
    ) {
      counted.add(key);
    }
  }
  return counted.size;
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setBrowserBadge(count: number): void {
  if (typeof document === "undefined") return;
  if (count <= 0) {
    if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
    return;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#e5484d";
    ctx.beginPath();
    ctx.arc(32, 32, 28, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(count > 9 ? "9+" : String(count), 32, 34);
    if (!badgeFavicon) {
      originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
      badgeFavicon = document.createElement("link");
      badgeFavicon.rel = "icon";
      badgeFavicon.type = "image/png";
      badgeFavicon.sizes.value = "64x64";
      originalFavicon?.remove();
      document.head.append(badgeFavicon);
    }
    badgeFavicon.href = canvas.toDataURL("image/png");
  } catch {
    // Ignore headless/restricted canvas environments.
  }
}
