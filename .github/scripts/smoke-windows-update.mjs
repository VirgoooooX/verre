import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [executable, installer, version, stateDirectory] = process.argv.slice(2);
const localOrigin = "http://127.0.0.1:47600";
const feedOrigin = "http://127.0.0.1:47681";
const baseline = "0.0.0";

async function request(origin, path, { body, session } = {}) {
  const headers = { Origin: origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (session) headers.Authorization = `Bearer ${session}`;
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3_000),
  });
  assert.equal(response.status, 200, path);
  return response.json();
}

async function waitFor(description, check) {
  let lastError;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(400);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

async function withClient(session, action) {
  const socket = new WebSocket(localOrigin.replace("http:", "ws:") + "/api/ws");
  let id = 0;
  function call(method, params = {}) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const listener = new AbortController();
      const timer = setTimeout(() => {
        listener.abort();
        reject(new Error(`${method} timed out`));
      }, 20_000);
      socket.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.id !== requestId) return;
        clearTimeout(timer);
        listener.abort();
        if (frame.error) reject(new Error(`${method}: ${frame.error.message}`));
        else resolve(frame.result);
      }, { signal: listener.signal });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
  }
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Desktop RPC connection failed")), { once: true });
      AbortSignal.timeout(5_000).addEventListener("abort", () => reject(new Error("Desktop RPC connection timed out")), { once: true });
    });
    await call("app.hello", { clientName: "Windows release smoke test", protocolVersion: 1, session });
    return await action(call);
  } finally {
    socket.close();
  }
}

const signature = (await readFile(`${installer}.sig`, "utf8")).trim();
const packageBytes = await readFile(installer);
const feed = { version, platforms: { "windows-x86_64": { signature, url: `${feedOrigin}/setup.exe` } } };
const server = createServer((req, res) => {
  if (req.url === "/latest.json") {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(feed));
  } else if (req.url === "/setup.exe") {
    res.writeHead(200, { "Content-Length": packageBytes.length }).end(packageBytes);
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(47681, "127.0.0.1", resolve);
});

try {
  const desktop = spawn(executable, [], { stdio: "ignore", windowsHide: true });
  await new Promise((resolve, reject) => {
    desktop.once("spawn", resolve);
    desktop.once("error", reject);
  });
  desktop.unref();
  await waitFor("the installed baseline", async () =>
    (await request(localOrigin, "/api/health")).version === baseline);
  const state = JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"));
  const { session } = await request(localOrigin, "/api/auth/local", { body: { token: state.localToken } });

  const { lanOrigin, pairedSession } = await withClient(session, async (call) => {
    await call("settings.update", { patch: { idleReleaseMinutes: 17, remoteResume: true } });
    const { lanUrl: lanOrigin } = await call("remote.set", { enabled: true, lan: true });
    const { code } = await call("remote.createPairing");
    const { session: pairedSession } = await request(lanOrigin, "/api/auth/pair", {
      body: { code, deviceName: "Remembered release smoke device" },
    });
    const update = await call("app.checkUpdate");
    assert.equal(update.currentVersion, baseline);
    assert.equal(update.latestVersion, version);
    assert.equal(update.canAutoInstall, true);
    const result = await call("app.installUpdate");
    assert.equal(result.restarting, true);
    assert.equal(result.openedExternal, false);
    console.log("The baseline accepted the signed update");
    return { lanOrigin, pairedSession };
  });

  await waitFor("the updated app to restart", async () =>
    (await request(localOrigin, "/api/health")).version === version);
  console.log("The updated app restarted");
  await withClient(session, async (call) => {
    const settings = await call("settings.get");
    assert.equal(settings.idleReleaseMinutes, 17);
    assert.equal(settings.remoteResume, true);
    await waitFor("LAN to resume at the original address", async () =>
      (await call("remote.status")).lanUrl === lanOrigin);
  });
  const device = await request(lanOrigin, "/api/auth/session", { session: pairedSession });
  assert.equal(device.remoteClient, true);
  console.log(`Verified signed in-app update to ${version}, restart, saved settings and LAN pairing`);
} finally {
  server.closeAllConnections();
  server.close();
}
