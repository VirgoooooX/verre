type AndroidPairingStorage = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  postMessage(message: string): void;
};

const SESSION = /^[0-9a-f]{32}\.[0-9a-f]{64}$/;
let requestId = 0;

export function isAndroidLanSession(session: string) {
  return location.protocol === "http:" && SESSION.test(session);
}

function pairingBridge() {
  return location.protocol === "http:"
    ? (window as Window & { verreAndroidSession?: AndroidPairingStorage }).verreAndroidSession
    : undefined;
}

export function hasAndroidPairingStorage() {
  return !!pairingBridge();
}

export function androidPairingStorage(action: "load" | "save" | "forget", session?: string) {
  const bridge = pairingBridge();
  if (!bridge || (session !== undefined && !SESSION.test(session))) return Promise.resolve(null);

  return new Promise<{ session?: string } | null>((resolve) => {
    const id = ++requestId;
    const finish = (result: { session?: string } | null) => {
      clearTimeout(timer);
      bridge.removeEventListener("message", receive);
      resolve(result);
    };
    const receive = (event: Event) => {
      let reply: { id?: number; ok?: boolean; session?: string } | null;
      try {
        reply = JSON.parse((event as MessageEvent<string>).data);
      } catch {
        return;
      }
      if (reply?.id !== id) return;
      finish(reply.ok ? { session: typeof reply.session === "string" && SESSION.test(reply.session) ? reply.session : undefined } : null);
    };
    const timer = setTimeout(() => finish(null), 2500);
    bridge.addEventListener("message", receive);
    try {
      bridge.postMessage(JSON.stringify({ id, action, session }));
    } catch {
      finish(null);
    }
  });
}
