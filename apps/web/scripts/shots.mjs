// Builds the mock UI, serves it on loopback and captures screenshots with headless Edge.
// Edge is driven over the DevTools protocol so the viewport is exact (plain --window-size has a
// minimum width) and a shot can type or click first. Output: <repo>/.orchestra/shots/*.png.
// Usage: pnpm shots [name-filter]
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const webDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoDir = resolve(webDir, "../..");
const outDir = join(repoDir, ".orchestra", "shots");
const distDir = join(webDir, "dist-mock");
const profileDir = join(repoDir, ".orchestra", "tmp", "edge-profile");
const edge = process.env.EDGE_PATH ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const filter = process.argv[2];

const id = (value) => encodeURIComponent(value);
const MAIN = id("codex:019a7f3e-raw-log");
const PENDING = id("devin:lovely-quartz-4821");
const QUESTION = id("claude:9a8b7c6d-rate-limit");
const PARENT = id("claude:6c1d2e4f-acp-review");
const LONG = id("codex:0199e0aa-index-hardening");
const READONLY = id("antigravity:conv-3f9e-landing");

const desktop = { width: 1440, height: 900, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 2, mobile: true };
/** The desktop app's window, with its embedded core and a stand-in for the Tauri commands. */
const app = { ...desktop, app: true };
const APP_SHIM = `window.__VERRE_DESKTOP__ = { platform: "windows", chrome: "custom", embeddedCore: true };
window.__TAURI_INTERNALS__ = { invoke: async (command) => (command === "launch_at_login" ? true : command === "list_font_families" ? [] : null) };`;

const send = (text, waitMs) => [
  { type: "focus", selector: "textarea" },
  { type: "text", text },
  { type: "key", key: "Enter" },
  { type: "wait", ms: waitMs },
];

const shots = [
  ["thread-dark", `/t/${MAIN}?theme=dark`, desktop],
  ["thread-light", `/t/${MAIN}?theme=light`, desktop],
  ["streaming", `/t/${MAIN}?theme=dark`, desktop, send("Check the working tree, then build the web app.", 1100)],
  ["streaming-permission", `/t/${MAIN}?theme=light`, desktop, send("Check the working tree, then build the web app.", 9000)],
  ["stream-narration", `/t/${MAIN}?theme=dark`, desktop, [...send("Check the working tree, then build the web app.", 9000), { type: "click", text: "Allow once" }, { type: "wait", ms: 500 }]],
  ["stream-complete", `/t/${MAIN}?theme=dark`, desktop, [...send("Check the working tree, then build the web app.", 9000), { type: "click", text: "Allow once" }, { type: "wait", ms: 2500 }]],
  ["new-thread-started", `/new?theme=light`, desktop, send("Reply with one word.", 1500)],
  ["new-thread-dark", `/new?theme=dark`, desktop],
  ["new-thread-light", `/new?theme=light&agent=antigravity`, desktop],
  ...[desktop,phone].map((viewport,index)=>["handoff-v3-stable-composer-"+index,`/t/${MAIN}?theme=light`,viewport,[
    {type:"wait",ms:500},
    {type:"assert",expression:'!!document.querySelector("header [data-header-usage]")'},
    {type:"assert",expression:'(()=>{const r=document.querySelector("textarea[data-composer]").getBoundingClientRect();window.__composerRect=[r.y,r.height];return true})()'},
    {type:"clickSelector",selector:"[data-harness-model-picker]"},{type:"wait",ms:200},
    {type:"clickSelector",selector:'button[aria-label="Claude Code"]'},{type:"wait",ms:600},
    {type:"assert",expression:'document.querySelector("[data-harness-model-picker]").getAttribute("data-handoff-pending")==="true"'},
    {type:"assert",expression:'!document.querySelector("[data-harness-panel] [role=status]")'},
    {type:"assert",expression:'(()=>{const r=document.querySelector("textarea[data-composer]").getBoundingClientRect();return Math.abs(r.y-window.__composerRect[0])<1&&Math.abs(r.height-window.__composerRect[1])<1})()'},
    {type:"clickSelector",selector:'button[aria-pressed][aria-label="Codex"]'},{type:"wait",ms:600},
    {type:"assert",expression:'!document.querySelector("[data-harness-model-picker]").hasAttribute("data-handoff-pending")'},
    {type:"assert",expression:'(()=>{const r=document.querySelector("textarea[data-composer]").getBoundingClientRect();return Math.abs(r.y-window.__composerRect[0])<1&&Math.abs(r.height-window.__composerRect[1])<1})()'},
    {type:"key",key:"Escape"},{type:"wait",ms:250},
    {type:"clickSelector",selector:"header [data-header-usage]"},{type:"wait",ms:200},
    {type:"assert",expression:'!!document.querySelector("[data-header-usage][data-popup-open]")'},
  ]]),
  ["project-filter-desktop", "/t/"+MAIN+"?theme=light", desktop, [
    {type:"wait",ms:300},
    {type:"clickSelector",selector:"[data-project-filter]"},{type:"wait",ms:200},
    {type:"assert",expression:'document.querySelectorAll("[data-project-filter-path]").length>=2'},
    {type:"clickSelector",selector:'[data-project-filter-path$="atlas-api"]'},{type:"wait",ms:450},
    {type:"assert",expression:'[...document.querySelectorAll("[data-project-header]")].every(e=>e.getAttribute("data-project-header").endsWith("atlas-api"))&&document.querySelectorAll("[data-project-header]").length===1'},
    {type:"assert",expression:'location.pathname.includes("codex")'},
    {type:"assert",expression:'JSON.parse(localStorage.getItem("verre:prefs")).sidebarProject.endsWith("atlas-api")'},
    {type:"assert",expression:'getComputedStyle(document.querySelector("[data-project-filter]")).backgroundColor==="rgba(0, 0, 0, 0)"&&!document.querySelector("[data-project-filter]").classList.contains("ring-1")'},
    {type:"reload"},{type:"wait",ms:900},
    {type:"assert",expression:'document.querySelectorAll("[data-project-header]").length===1&&document.querySelector("[data-project-header]").getAttribute("data-project-header").endsWith("atlas-api")'},
    {type:"clickSelector",selector:"[data-project-filter]"},{type:"wait",ms:200},
    {type:"clickSelector",selector:"[data-project-filter-all]"},{type:"wait",ms:300},
    {type:"assert",expression:'document.querySelectorAll("[data-project-header]").length>1'},
  ]],
  ["project-icons-desktop", "/t/"+MAIN+"?theme=light", desktop, [
    {type:"wait",ms:400},
    {type:"assert",expression:'!!document.querySelector("[data-project-header] img")'},
    {type:"contextSelector",selector:'[data-project-header$="verre"]'},
    {type:"wait",ms:250},{type:"clickSelector",selector:"[data-project-icon-action]"},{type:"wait",ms:400},
    {type:"assert",expression:'!!document.querySelector("[data-project-icon-dialog]")'},
    {type:"assert",expression:'document.querySelectorAll("[data-project-image]").length===3'},
    {type:"clickSelector",selector:'[data-project-image="assets/logo.png"]'},{type:"wait",ms:350},
    {type:"assert",expression:'!document.querySelector("[data-project-icon-dialog]")'},
  ]],
  ...[desktop,phone].map((viewport,index)=>["handoff-v3-complete-picker-"+index,"/t/"+MAIN+"?theme=light",viewport,[
    {type:"wait",ms:300},
    {type:"clickSelector",selector:"[data-harness-model-picker]"},{type:"wait",ms:250},
    {type:"assert",expression:'(()=>{const r=document.querySelector("[data-harness-panel]").getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1})()'},
    {type:"assert",expression:'!!document.querySelector("[data-picker-model]")'},
    ...(index?[{type:"clickSelector",selector:"[data-mobile-picker-settings]"},{type:"wait",ms:100}]:[]),
    {type:"assert",expression:'document.querySelector("[data-picker-option=reasoning_effort]").getBoundingClientRect().height>0'},
    {type:"clickSelector",selector:'[data-picker-option=reasoning_effort] [data-picker-value=high]'},{type:"wait",ms:250},
    {type:"assert",expression:'document.querySelector("[data-harness-model-picker]").textContent.includes("High")&&!!document.querySelector("[data-harness-panel]")'},
    {type:"assert",expression:'document.querySelector("[data-picker-option=reasoning_effort]").textContent.includes("Reasoning")&&!document.querySelector("[data-harness-panel]").textContent.includes("Model settings")'},
    {type:"assert",expression:'[...document.querySelectorAll("[data-picker-policy=permissions]")].some(e=>e.getBoundingClientRect().height>0)'},
    {type:"clickSelector",selector:(index?'[data-picker-settings] ':'[data-picker-footer] ')+'[data-picker-policy=permissions]'},{type:"wait",ms:200},
    {type:"clickSelector",selector:'[data-policy-option=permissions][data-picker-value=":workspace"]'},{type:"wait",ms:250},
    {type:"assert",expression:'!!document.querySelector("[data-harness-panel]")&&[...document.querySelectorAll("[data-picker-policy=permissions]")].some(e=>e.getAttribute("data-policy-current")===":workspace")'},
    ...(index?[{type:"clickSelector",selector:"[data-mobile-picker-settings]"},{type:"wait",ms:100}]:[]),
    {type:"assert",expression:'(()=>{const e=[...document.querySelectorAll("[data-picker-star]")].find(e=>e.getAttribute("data-picker-star")==="gpt-5.5");if(!e)return false;if(e.getAttribute("aria-pressed")!=="true")e.click();return true})()'},{type:"wait",ms:150},
    {type:"clickSelector",selector:'button[aria-label="Favorite models"]'},{type:"wait",ms:150},
    {type:"assert",expression:'[...document.querySelectorAll("[data-picker-model]")].some(e=>e.getAttribute("data-picker-model")==="gpt-5.5")'},
    {type:"clickSelector",selector:'[data-picker-model="gpt-5.5"]'},{type:"wait",ms:250},
    {type:"assert",expression:'[...document.querySelectorAll("[data-picker-model]")].some(e=>e.getAttribute("data-picker-model")==="gpt-5.5"&&e.getAttribute("aria-pressed")==="true")'},
    {type:"assert",expression:'JSON.parse(localStorage.getItem("verre:prefs")).favoriteModels.some(f=>f.value==="gpt-5.5")'},
    {type:"clickSelector",selector:'button[aria-label="Close model settings"]'},{type:"wait",ms:150},
    {type:"assert",expression:'!document.querySelector("[data-harness-panel]")&&document.querySelector("[data-harness-model-picker]").textContent.includes("GPT-5.5")'},
  ].map(action=>index&&action.type==="clickSelector"?{...action,type:"tapSelector"}:action)]),
  ["handoff-v3-picker-polished", "/t/"+MAIN+"?theme=light",desktop,[
    {type:"clickSelector",selector:"[data-harness-model-picker]"},{type:"wait",ms:250},
    {type:"assert",expression:'document.querySelector("[data-picker-footer]").getBoundingClientRect().height<=58'},
    {type:"assert",expression:'document.querySelector("[data-harness-panel]").textContent.includes("Reasoning")&&!document.querySelector("[data-harness-panel]").textContent.includes("Model settings")'},
  ]],
  ["handoff-v3-unified-picker", `/t/${MAIN}?theme=light`, desktop, [
    {type:"clickSelector",selector:"[data-harness-model-picker]"},{type:"wait",ms:250},
    {type:"assert",expression:'[...document.querySelectorAll("input")].some(e=>e.getAttribute("aria-label")==="Search models")'},
    {type:"assert",expression:`!!document.querySelector('button[aria-label="Claude Code"]')`},
    {type:"assert",expression:'document.querySelector("[data-harness-model-picker]").parentElement.classList.contains("flex-nowrap")'},
    {type:"clickSelector",selector:'button[aria-label="Claude Code"]'},{type:"wait",ms:500},
    {type:"assert",expression:`location.pathname.includes("codex") && document.querySelector('button[aria-label="Claude Code"]').getAttribute("aria-pressed")==="true"`},
  ]],
  ["handoff-v3-native-commands", `/t/${MAIN}?theme=light`, desktop, [
    {type:"focus",selector:"textarea"},{type:"text",text:"/"},{type:"wait",ms:250},
    {type:"assert",expression:'["/model","/goal","/feedback","/usage-limits"].every(n=>[...document.querySelectorAll("[role=option]")].some(e=>e.textContent.startsWith(n)))'},
    {type:"text",text:"model"},{type:"key",key:"Enter"},{type:"wait",ms:300},
    {type:"assert",expression:'[...document.querySelectorAll("input")].some(e=>e.getAttribute("aria-label")==="Search models")'},
  ]],
  ["handoff-v3-combined-activity", `/t/${MAIN}?theme=light`, desktop, [
    { type: "clickSelector", selector: "[data-harness-model-picker]" },
    { type: "wait", ms: 200 },
    { type: "clickSelector", selector: 'button[aria-label="Claude Code"]' },
    { type: "wait", ms: 500 },
    { type: "key", key: "Escape" },
    { type: "assert", expression: `(() => {
      const png = document.createElement("canvas").toDataURL("image/png").split(",")[1];
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], "test.png", { type: "image/png" }));
      const composer = document.querySelector("textarea");
      if (!composer) return false;
      composer.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      return true;
    })()` },
    { type: "wait", ms: 150 },
    ...send("Check the working tree.", 1000),
    { type: "assert", expression: '(() => { const group = document.querySelector("[data-logical-timeline] [data-work-group=live]"); if (!group?.textContent.includes("git status --short")) return false; group.dataset.testActivity = ""; return true; })()' },
    { type: "wait", ms: 2000 },
    { type: "clickSelector", selector: '[data-test-activity][data-work-group=done] [role=button][aria-expanded=false]' },
    { type: "assert", expression: 'document.querySelector("[data-test-activity]")?.textContent.includes("git status --short")' },
    { type: "assert", expression: 'document.querySelectorAll("[data-docked-request]").length === 1' },
    { type: "clickSelector", selector: '[data-logical-timeline] button[aria-haspopup=dialog]:has(img)' },
    { type: "wait", ms: 200 },
    { type: "assert", expression: 'document.querySelector("[role=dialog] img")?.naturalWidth === 300' },
    { type: "clickSelector", selector: '[role=dialog] button[aria-label="Close"]' },
  ]],
  ["handoff-v3-history-edit", `/t/${MAIN}?theme=light`, desktop, [
    { type: "assert", expression: `(() => {
      localStorage.setItem("verre:drafts", JSON.stringify({
        "new/d:/dev/projects/verre": { text: "Keep this project draft", mentioned: [] },
      }));
      return true;
    })()` },
    { type: "reload" },
    { type: "wait", ms: 600 },
    { type: "focus", selector: "textarea[data-composer]" },
    { type: "text", text: "Keep the source thread draft" },
    { type: "assert", expression: `(() => {
      const edits = [...document.querySelectorAll('button[aria-label="Edit from here"]')];
      if (edits.length !== 2) return false;
      edits[1].click();
      return true;
    })()` },
    { type: "wait", ms: 200 },
    { type: "assert", expression: `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog?.textContent.includes("Original chat and files stay as is.")) return false;
      const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Branch & edit");
      if (!confirm) return false;
      confirm.click();
      confirm.click();
      return true;
    })()` },
    { type: "wait", ms: 700 },
    { type: "assert", expression: `(() => {
      const area = document.querySelector("textarea[data-composer]");
      return location.pathname === "/t/codex%3Afork-1" && document.activeElement === area &&
        area.value === "Also run the core tests so we know the wire log tests still pass." &&
        !document.querySelector("[data-chat-timeline]").textContent.includes(area.value);
    })()` },
    { type: "assert", expression: "(history.back(), true)" },
    { type: "wait", ms: 600 },
    { type: "assert", expression: `(() => {
      const area = document.querySelector("textarea[data-composer]");
      const edits = [...document.querySelectorAll('button[aria-label="Edit from here"]')];
      if (edits.length !== 2 || area.value !== "Keep the source thread draft") return false;
      edits[0].click();
      return true;
    })()` },
    { type: "wait", ms: 200 },
    { type: "assert", expression: `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const confirm = dialog && [...dialog.querySelectorAll("button")].find(b => b.textContent === "New chat");
      if (!confirm) return false;
      confirm.click();
      return true;
    })()` },
    { type: "wait", ms: 600 },
    { type: "assert", expression: `(() => {
      const area = document.querySelector("textarea[data-composer]");
      const drafts = JSON.parse(localStorage.getItem("verre:drafts"));
      return location.pathname === "/new" && new URLSearchParams(location.search).has("branch") &&
        document.activeElement === area && area.value.startsWith("Add a raw log panel") &&
        !area.value.includes("Keep this project draft") &&
        drafts["new/d:/dev/projects/verre"].text === "Keep this project draft";
    })()` },
  ]],
  ["handoff-v3-slash", `/t/${MAIN}?theme=light`, desktop, [
    {type:"focus",selector:"textarea"},{type:"text",text:"/"},{type:"wait",ms:300},
    {type:"assert",expression:'[...document.querySelectorAll("[role=option]")].some(e=>e.textContent.includes("/review") && !e.querySelector(".lucide-slash"))'},
    {type:"key",key:"Escape"},
    {type:"clickSelector",selector:"[data-harness-model-picker]"},
    {type:"wait",ms:150},{type:"clickSelector",selector:'button[aria-label="Claude Code"]'},
    {type:"wait",ms:500},{type:"key",key:"Escape"},
    {type:"wait",ms:500},{type:"focus",selector:"textarea"},
    {type:"assert",expression:'document.querySelector("[data-harness-model-picker]").getAttribute("data-handoff-pending")==="true"'},
    {type:"assert",expression:'location.pathname.includes("codex")'},
    {type:"key",key:"End"},{type:"text",text:"security"},
    {type:"wait",ms:400},
    {type:"assert",expression:'[...document.querySelectorAll("[role=option]")].some(e=>e.textContent.includes("/security-review"))'},
  ]],
  ["mention-popup", `/new?theme=dark`, desktop, [{ type: "focus", selector: "textarea" }, { type: "text", text: "Explain @comp" }, { type: "wait", ms: 600 }]],
  ["mention-popup-skills", `/t/${MAIN}?theme=dark`, desktop, [{ type: "focus", selector: "textarea" }, { type: "text", text: "Use @" }, { type: "wait", ms: 600 }]],
  ["mention-popup-skills-narrow", `/t/${MAIN}?theme=light&lang=zh`, { width: 360, height: 800, scale: 2, mobile: true }, [{ type: "focus", selector: "textarea" }, { type: "text", text: "@re" }, { type: "wait", ms: 600 }]],
  ["settings-agents", `/settings/agents?theme=dark`, desktop],
  ["settings-agents-narrow", `/settings/agents?theme=light`, { width: 320, height: 900, scale: 2, mobile: true }],
  ["composer-model-options", `/t/${MAIN}?theme=dark`, desktop, [{ type: "click", selector: 'button[aria-label="Harness and model"]' }, { type: "wait", ms: 400 }]],
  ["usage-overview", `/t/${MAIN}?theme=dark`, desktop, [{ type: "click", selector: 'button[aria-label="Rate limits"]' }, { type: "wait", ms: 400 }]],
  ["settings-custom-agent", `/settings/agents?theme=light`, desktop, [{ type: "click", text: "Add agent" }, { type: "wait", ms: 400 }, { type: "focus", selector: "#custom-name" }, { type: "text", text: "Echo ACP" }, { type: "wait", ms: 300 }]],
  ["signin-device-code", `/new?theme=dark&agent=antigravity`, desktop, [{ type: "click", text: "Sign in with a code" }, { type: "wait", ms: 1500 }]],
  ["remote-client-settings", `/settings/remote?theme=dark&remote=1`, desktop],
  ["new-thread-load-options", `/new?theme=light&agent=devin`, desktop],
  ["new-thread-options-loaded", `/new?theme=light&agent=devin`, desktop, [{ type: "click", text: "Load options from Devin" }, { type: "wait", ms: 800 }]],
  ["remote-client-new-thread", `/new?theme=dark&remote=1&agent=antigravity`, desktop],
  ["settings-remote", `/settings/remote?theme=light&pairing=1`, desktop],
  ["settings-remote-setup-zh", `/settings/remote?theme=dark&setup=1&lang=zh`, desktop],
  ["settings-general-app-zh", `/settings/general?theme=light&lang=zh`, app],
  ["settings-remote-lan-zh", `/settings/remote?theme=light&setup=1&lang=zh`, desktop, [{ type: "click", text: "启动" }, { type: "wait", ms: 400 }]],
  ["settings-about-zh", `/settings/about?theme=dark&lang=zh`, desktop],
  ["permission-request", `/t/${PENDING}?theme=dark`, desktop],
  ["question-request", `/t/${QUESTION}?theme=light`, desktop],
  ["child-session-expanded", `/t/${PARENT}?theme=dark&expand=children`, desktop],
  ["raw-log-panel", `/t/${MAIN}?theme=dark&panel=raw`, desktop],
  ["changes-panel", `/t/${PARENT}?theme=light&panel=changes`, desktop, [{ type: "wait", ms: 300 }, { type: "focus", selector: "[data-right-drawer] [role=button]" }, { type: "key", key: "Enter" }, { type: "wait", ms: 500 }]],
  ["sidebar-verre-scope", `/t/${MAIN}?theme=dark`, desktop, [{ type: "click", text: "Verre" }, { type: "wait", ms: 300 }]],
  ["long-thread", `/t/${LONG}?theme=dark`, desktop],
  ["timeline-load-older-at-top", `/t/${LONG}?theme=light`, desktop, [
    { type: "wait", ms: 400 },
    { type: "assert", expression: `(() => {
      const timeline = document.querySelector("[data-chat-timeline]");
      const first = timeline?.querySelector("[data-row-id]");
      if (!first || timeline.scrollTop <= 0) return false;
      window.beforeOlderRow = first.dataset.rowId;
      const initialOffset = first.getBoundingClientRect().top - timeline.getBoundingClientRect().top + timeline.scrollTop;
      window.beforeOlderOffset = initialOffset;
      timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100000 }));
      timeline.scrollTop = 0;
      return true;
    })()` },
    { type: "wait", ms: 250 },
    { type: "assert", expression: `(() => {
      const timeline = document.querySelector("[data-chat-timeline]");
      const first = timeline.querySelector("[data-row-id]");
      const prior = timeline.querySelector('[data-row-id="' + CSS.escape(window.beforeOlderRow) + '"]');
      return first.dataset.rowId !== window.beforeOlderRow && prior && timeline.scrollTop > 0 &&
        Math.abs(prior.getBoundingClientRect().top - timeline.getBoundingClientRect().top - window.beforeOlderOffset) < 2;
    })()` },
    ...Array.from({ length: 14 }, () => [
      { type: "assert", expression: `(() => {
        const timeline = document.querySelector("[data-chat-timeline]");
        if (timeline.textContent.includes("Step 1:")) return true;
        timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100000 }));
        timeline.scrollTop = 0;
        return true;
      })()` },
      { type: "wait", ms: 180 },
    ]).flat(),
    { type: "assert", expression: 'document.querySelector("[data-chat-timeline]").textContent.includes("Step 1:")' },
  ]],
  ["long-thread-narrow", `/t/${LONG}?theme=light&lang=zh`, { width: 420, height: 900, scale: 2, mobile: true }],
  ["read-only", `/t/${READONLY}?theme=light`, desktop],
  ["palette", `/t/${MAIN}?theme=dark&palette=1`, desktop, [{ type: "text", text: "raw" }, { type: "wait", ms: 600 }]],
  ["empty", `/?theme=light`, desktop],
  ["thread-zh", `/t/${PARENT}?theme=light&lang=zh`, desktop],
  ["pairing", `/?theme=dark&pair=1&code=K7M-4QX`, phone],
  ["phone-thread", `/t/${MAIN}?theme=dark`, phone],
  ["phone-light", `/t/${PENDING}?theme=light`, phone],
  ["phone-sidebar", `/t/${MAIN}?theme=dark&sidebar=1`, phone],
  ["phone-new-thread", `/new?theme=light`, phone],
  ["phone-raw-log", `/t/${MAIN}?theme=dark&panel=raw`, phone],
  ["phone-composer", `/t/${LONG}?theme=light&lang=zh`, phone],
  ["phone-composer-narrow", `/t/${LONG}?theme=dark`, { width: 320, height: 700, scale: 2, mobile: true }],
  ["phone-composer-remote", `/t/${QUESTION}?theme=light&remote=1`, phone],
  ["phone-notifications-remote", `/settings/notifications?theme=light&remote=1&lang=zh`, { ...phone, height: 1300 }],
  ["phone-settings", `/settings/remote?theme=dark&pairing=1`, phone],
  ["phone-remote-setup", `/settings/remote?theme=light&setup=1`, phone],
  ["theme-appearance-paper", `/settings/appearance?theme=light&palette=paper&chrome=windows`, desktop],
  ["theme-appearance-zh-dark", `/settings/appearance?theme=dark&palette=parchment&chrome=windows&lang=zh`, desktop],
  ["theme-thread-parchment", `/t/${MAIN}?theme=light&palette=parchment&chrome=windows`, desktop],
  ["theme-thread-paper-dark-drawer", `/t/${MAIN}?theme=dark&palette=paper&chrome=windows&panel=raw`, desktop],
  ["theme-thread-solarized-dark", `/t/${MAIN}?theme=dark&palette=solarized&chrome=windows`, desktop],
  ["theme-thread-rose-pine", `/t/${MAIN}?theme=light&palette=rose-pine&chrome=windows`, desktop],
  ["theme-thread-t3chat-dark", `/t/${MAIN}?theme=dark&palette=t3-chat`, desktop],
  ["theme-thread-grove-macos", `/t/${MAIN}?theme=dark&palette=grove&chrome=macos`, desktop],
  ["theme-thread-ocean", `/t/${MAIN}?theme=light&palette=ocean&chrome=windows`, desktop],
  ["theme-thread-ember-dark", `/t/${MAIN}?theme=dark&palette=ember&chrome=windows`, desktop],
  ["theme-thread-iris", `/t/${MAIN}?theme=light&palette=iris&chrome=windows`, desktop],
  ["theme-new-thread-chrome", `/new?theme=light&palette=paper&chrome=windows`, desktop],
  ["theme-editor", `/settings/appearance?theme=light&palette=paper&chrome=windows`, desktop, [{ type: "click", text: "New theme" }, { type: "wait", ms: 500 }]],
  ["theme-import", `/settings/appearance?theme=dark&chrome=windows`, desktop, [{ type: "click", text: "Import JSON" }, { type: "wait", ms: 400 }]],
  ["theme-palette-search", `/t/${MAIN}?theme=light&palette=1`, desktop, [{ type: "text", text: ">paper" }, { type: "wait", ms: 600 }]],
].filter(([name]) => !filter || name.includes(filter));

if (!existsSync(edge)) {
  console.error(`Edge not found at ${edge}; set EDGE_PATH.`);
  process.exit(1);
}

console.log("building mock UI…");
execFileSync(process.execPath, [join(webDir, "node_modules", "vite", "bin", "vite.js"), "build", "--mode", "mock", "--outDir", "dist-mock", "--logLevel", "warn"], {
  cwd: webDir,
  stdio: "inherit",
});

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  let file = normalize(join(distDir, decodeURIComponent(url.pathname)));
  if (!file.startsWith(distDir) || !existsSync(file) || statSync(file).isDirectory()) file = join(distDir, "index.html");
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(file).pipe(res);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address();

rmSync(profileDir, { recursive: true, force: true });
mkdirSync(profileDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const browser = spawn(
  edge,
  [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const portFile = join(profileDir, "DevToolsActivePort");
const deadline = Date.now() + 30_000;
while (!existsSync(portFile) || readFileSync(portFile, "utf8").split("\n").length < 2) {
  if (Date.now() > deadline) throw new Error("Edge did not open a DevTools port");
  await new Promise((r) => setTimeout(r, 100));
}
const [debugPort, browserPath] = readFileSync(portFile, "utf8").trim().split("\n");

const socket = new WebSocket(`ws://127.0.0.1:${debugPort}${browserPath}`);
await new Promise((done, fail) => {
  socket.onopen = done;
  socket.onerror = fail;
});
let nextId = 1;
const pending = new Map();
const listeners = new Set();
socket.onmessage = (message) => {
  const data = JSON.parse(message.data);
  if (data.id && pending.has(data.id)) {
    const { done, fail } = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) fail(new Error(data.error.message));
    else done(data.result);
  } else for (const listener of listeners) listener(data);
};
const cdp = (method, params = {}, sessionId) =>
  new Promise((done, fail) => {
    const callId = nextId++;
    pending.set(callId, { done, fail });
    socket.send(JSON.stringify({ id: callId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
const once = (method, sessionId) =>
  new Promise((done) => {
    const listener = (event) => {
      if (event.method === method && event.sessionId === sessionId) {
        listeners.delete(listener);
        done(event.params);
      }
    };
    listeners.add(listener);
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function capture(name, path, view, actions = []) {
  const lang = path.includes("lang=") ? "" : "&lang=en";
  const url = `http://127.0.0.1:${port}${path}${path.includes("?") ? "&" : "?"}mock=1${lang}`;
  // A fresh context per shot keeps remembered preferences, such as the last thread, from leaking into the next shot.
  const { browserContextId } = await cdp("Target.createBrowserContext");
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  try {
    await cdp("Page.enable", {}, sessionId);
    await cdp("Emulation.setDeviceMetricsOverride", { width: view.width, height: view.height, deviceScaleFactor: view.scale, mobile: view.mobile }, sessionId);
    if (view.mobile) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
    const loaded = once("Page.loadEventFired", sessionId);
    if (view.app) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: APP_SHIM }, sessionId);
    await cdp("Page.navigate", { url }, sessionId);
    await loaded;
    await sleep(1200);
    for (const action of actions) {
      if (action.type === "wait") await sleep(action.ms);
      if(action.type==="drag"){
        const {result}=await cdp("Runtime.evaluate",{expression:`(()=>{const r=document.querySelector(${JSON.stringify(action.selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+Math.min(r.height/2,250)}})()`,returnByValue:true},sessionId);
        const {x,y}=result.value;
        await cdp("Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"left",buttons:1,clickCount:1},sessionId);
        const end=Math.max(1,Math.min(view.width-1,x+action.dx));
        for(let i=1;i<=8;i++){await cdp("Input.dispatchMouseEvent",{type:"mouseMoved",x:x+(end-x)*i/8,y,button:"left",buttons:1},sessionId);await sleep(20);}
        await cdp("Input.dispatchMouseEvent",{type:"mouseReleased",x:end,y,button:"left",buttons:0,clickCount:1},sessionId);
      }
      if(action.type==="reload"){
        const loaded=once("Page.loadEventFired",sessionId);
        await cdp("Page.reload",{},sessionId);
        await loaded;
      }
      if(action.type==="contextSelector"){
        const {result}=await cdp("Runtime.evaluate",{expression:"(()=>{const r=document.querySelector("+JSON.stringify(action.selector)+").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()",returnByValue:true},sessionId);
        const {x,y}=result.value;
        await cdp("Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"right",buttons:2,clickCount:1},sessionId);
        await cdp("Input.dispatchMouseEvent",{type:"mouseReleased",x,y,button:"right",buttons:0,clickCount:1},sessionId);
      }
      if(action.type==="tapSelector"){
        const {result}=await cdp("Runtime.evaluate",{expression:"(()=>{const e=document.querySelector("+JSON.stringify(action.selector)+");if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()",returnByValue:true},sessionId);
        if(!result.value)throw new Error("Cannot tap "+action.selector);
        const {x,y}=result.value;
        await cdp("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]},sessionId);
        await cdp("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},sessionId);
      }
      if(action.type==="clickSelector"){
        const {result}=await cdp("Runtime.evaluate",{expression:`(()=>{const e=document.querySelector(${JSON.stringify(action.selector)});if(!e||e.disabled)return false;e.click();return true;})()`,returnByValue:true},sessionId);
        if(!result.value)throw new Error("Cannot click "+action.selector);
      }
      if (action.type === "select") {
        const {result}=await cdp("Runtime.evaluate",{expression:`(()=>{const e=document.querySelector(${JSON.stringify(action.selector)});if(!e||e.disabled)return false;e.value=${JSON.stringify(action.value)};e.dispatchEvent(new Event("change",{bubbles:true}));return true;})()`,returnByValue:true},sessionId);
        if(!result.value)throw new Error("Cannot select "+action.selector);
      }
      if (action.type === "assert") {
        const {result}=await cdp("Runtime.evaluate",{expression:action.expression,returnByValue:true},sessionId);
        if(!result.value)throw new Error("Assertion failed: "+action.expression);
      }
      if (action.type === "focus")
        await cdp("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(action.selector)})?.focus()` }, sessionId);
      if (action.type === "click" && action.selector) await cdp("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(action.selector)})?.click()` }, sessionId);
      else if (action.type === "click")
        await cdp("Runtime.evaluate", { expression: `[...document.querySelectorAll("button")].find((b) => [...b.childNodes].filter((n) => n.nodeName !== "KBD").map((n) => n.textContent).join("").trim() === ${JSON.stringify(action.text)})?.click()` }, sessionId);
      if (action.type === "text") await cdp("Input.insertText", { text: action.text }, sessionId);
      if (action.type === "key") {
        const key = { key: action.key, code: action.key, windowsVirtualKeyCode: action.key === "Enter" ? 13 : 0 };
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key }, sessionId);
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key }, sessionId);
      }
    }
    await sleep(300);
    const { data } = await cdp("Page.captureScreenshot", { format: "png" }, sessionId);
    const file = join(outDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    console.log(`✓ ${name} (${view.width}x${view.height}@${view.scale}x) ${file}`);
  } catch (error) {
    if (name.startsWith("handoff-v3") || name.startsWith("sidebar-resize") || name.startsWith("project-")) process.exitCode=1;
    console.log(`✗ ${name}: ${error.message}`);
  } finally {
    await cdp("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
  }
}

try {
  for (const [name, path, view, actions] of shots) await capture(name, path, view, actions);
} finally {
  await cdp("Browser.close").catch(() => undefined);
  socket.close();
  browser.kill();
  server.close();
}
