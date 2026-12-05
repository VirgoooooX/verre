import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "~/ext/android/pairingStorage") {
      return next(new URL("../src/ext/android/pairingStorage.ts", import.meta.url).href, context);
    }
    if (context.parentURL?.endsWith("/api/ws.ts") && ["./session", "./protocol"].includes(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const { getSession, restoreAndroidSession, setSession } = await import("../src/api/session.ts");
const { httpAuth } = await import("../src/api/ws.ts");
hooks.deregister();

const session = `${"0".repeat(32)}.${"1".repeat(64)}`;
const old = `${"2".repeat(32)}.${"3".repeat(64)}`;
const remoteKey = "verre:remote-session";
const origin = "http://192.168.0.2:47600";

function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

function fixture(t) {
  const native = new Map();
  const bridge = new EventTarget();
  bridge.postMessage = (message) => {
    const request = JSON.parse(message);
    const host = location.origin;
    if (request.action === "save") native.set(host, request.session);
    if (request.action === "forget" && (!request.session || native.get(host) === request.session)) native.delete(host);
    bridge.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ id: request.id, ok: true, session: native.get(host) }),
    }));
  };
  t.mock.method(globalThis, "fetch", async (path, { headers }) => {
    assert.equal(path, "/api/auth/session");
    return headers.authorization === `Bearer ${session}`
      ? Response.json({ authenticated: true, remoteClient: true })
      : new Response(null, { status: 401 });
  });
  const open = (address = origin) => {
    globalThis.location = new URL(address);
    globalThis.sessionStorage = storage();
    globalThis.localStorage = storage();
    globalThis.window = { sessionStorage, localStorage, verreAndroidSession: bridge };
  };
  open();
  return { native, open, bridge };
}

test("a remembered Android LAN pairing survives reopening the WebView without web storage", async (t) => {
  const { native, open } = fixture(t);
  await setSession(session, true, true);
  assert.equal(native.get(origin), session);
  assert.equal(window.localStorage.getItem(remoteKey), null);
  open();
  await restoreAndroidSession();
  assert.equal(getSession(), session);
  assert.equal((await httpAuth.session()).remoteClient, true);
  open("http://192.168.0.2:47601");
  await restoreAndroidSession();
  assert.equal(getSession(), null);
});

test("migrate only a validated browser pairing and clear only rejected credentials", async (t) => {
  const { native, open } = fixture(t);
  await restoreAndroidSession();
  window.localStorage.setItem(remoteKey, session);
  assert.ok(await httpAuth.session());
  assert.equal(getSession(), session);
  assert.equal(native.get(origin), session);
  assert.equal(window.localStorage.getItem(remoteKey), null);

  open();
  window.localStorage.setItem(remoteKey, old);
  await restoreAndroidSession();
  assert.ok(await httpAuth.session());
  assert.equal(getSession(), session);
  assert.equal(native.get(origin), session);

  await setSession(old, true, true);
  assert.equal(await httpAuth.session(), null);
  assert.equal(native.has(origin), false);
});

test("temporary pairings stay in the tab and an unavailable bridge falls back to WebView storage", async (t) => {
  const { native, open } = fixture(t);
  await setSession(old, true, true);
  await setSession(session, false, true);
  assert.equal(native.has(origin), false);
  assert.equal(getSession(), session);
  open();
  await restoreAndroidSession();
  assert.equal(getSession(), null);
  delete window.verreAndroidSession;
  await setSession(session, true, true);
  assert.equal(window.localStorage.getItem(remoteKey), session);
});

test("a transient native storage failure leaves the pairing available for retry", async (t) => {
  const { native, bridge } = fixture(t);
  await restoreAndroidSession();
  native.set(origin, session);
  const deliver = bridge.postMessage;
  bridge.postMessage = () => { throw new Error("storage unavailable"); };
  await assert.rejects(httpAuth.session(), /temporarily unavailable/);
  assert.equal(native.get(origin), session);
  bridge.postMessage = deliver;
  assert.ok(await httpAuth.session());
});
