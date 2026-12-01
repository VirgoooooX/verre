const KEY = "verre:session";
const REMOTE_KEY = "verre:remote-session";
let memory: string | null = null;

type AndroidPairingStorage = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  postMessage: (message: string) => void;
};
let storageRequestId = 0;

function androidStorage(): AndroidPairingStorage | undefined {
  return location.protocol === "http:"
    ? (window as Window & { verreAndroidSession?: AndroidPairingStorage }).verreAndroidSession
    : undefined;
}

export function hasAndroidPairingStorage() {
  return !!androidStorage();
}

function androidSession(storage: AndroidPairingStorage, action: "load" | "save" | "forget", session?: string) {
  return new Promise<string | null>((resolve, reject) => {
    const id = ++storageRequestId;
    const cleanup = () => {
      storage.removeEventListener("message", receive);
      window.clearTimeout(timer);
    };
    const receive = (event: Event) => {
      const result = JSON.parse((event as MessageEvent<string>).data) as { id?: number; ok?: boolean; session?: string };
      if (result.id !== id) return;
      cleanup();
      if (result.ok) resolve(result.session ?? null);
      else reject(new Error("Android pairing storage failed"));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Android pairing storage did not respond"));
    }, 2500);
    storage.addEventListener("message", receive);
    try {
      storage.postMessage(JSON.stringify({ id, action, session }));
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function restoreAndroidSession() {
  const storage = androidStorage();
  if (storage) memory = await androidSession(storage, "load").catch(() => null);
}

export function newPairingSession(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 32)}.${hex.slice(32)}`;
}

export function takeLocalToken(): string | null {
  const match = /^#token=([^&]+)/.exec(location.hash);
  if (!match) return null;
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  return match[1] ?? null;
}

export function getSession(): string | null {
  return readSession("sessionStorage", KEY) ??
    (location.protocol === "https:" ? readSession("localStorage", REMOTE_KEY) : null) ??
    memory;
}

export function pairedDraftStorageKey(session: string | null): string | null {
  const id = session?.match(/^([a-f0-9]{32})\.[a-f0-9]{64}$/)?.[1];
  return id ? `verre:remote-drafts:${id}` : null;
}

function readSession(storage: "sessionStorage" | "localStorage", key: string) {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
}

export async function setSession(session: string, rememberRemote: boolean, remote: boolean) {
  const storage = remote ? androidStorage() : undefined;
  if (storage) await androidSession(storage, rememberRemote ? "save" : "forget", rememberRemote ? session : undefined);
  memory = session;
  if (storage && rememberRemote) {
    try { sessionStorage.removeItem(KEY); } catch { /* The session is stored by Android. */ }
    return;
  }
  if (rememberRemote && location.protocol === "https:") {
    try {
      localStorage.setItem(REMOTE_KEY, session);
      sessionStorage.removeItem(KEY);
      return;
    } catch {
      // Use tab storage if the browser blocks persistent storage.
    }
  }
  try {
    sessionStorage.setItem(KEY, session);
  } catch {
    // The in-memory session still works with storage disabled.
  }
}

export async function clearSession(session: string | null) {
  if (!session) return;
  if (memory === session) memory = null;
  removeMatchingSession("sessionStorage", KEY, session);
  if (location.protocol === "https:") removeMatchingSession("localStorage", REMOTE_KEY, session);
  const storage = androidStorage();
  if (storage && pairedDraftStorageKey(session)) {
    await androidSession(storage, "forget", session).catch(() => undefined);
  }
  const draftsKey = pairedDraftStorageKey(session);
  if (draftsKey) {
    try {
      sessionStorage.removeItem(draftsKey);
    } catch {
      return;
    }
  }
}

function removeMatchingSession(storage: "sessionStorage" | "localStorage", key: string, session: string) {
  try {
    if (window[storage].getItem(key) === session) window[storage].removeItem(key);
  } catch {
    // The browser can block storage access.
  }
}
