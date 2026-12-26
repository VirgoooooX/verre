import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Item, ItemOf } from "~/api/types";
vi.mock("~/i18n", () => ({ useT: () => (key: string) => key, useLang: () => "en", htmlLangTag: (s: string) => s }));
vi.mock("~/components/chat/toolBody", () => ({ ToolBodyLoader: () => null }));
import { AutomationCard, AutomationDraft, AutomationMessage, AutomationTimeline, runTime } from "./AutomationCard";

const msg = { id: "msg", type: "agent_message", turnId: "1" } as ItemOf<"agent_message">;
const origin = (id: string) => ({ threadId: "codex:example", nativeItemId: id });
const id = "Automation_fixture";
function render(body: ItemOf<"tool_call">["output"], requested: string | null, draft?: (s: string) => void) {
  const call: Item = { type: "tool_call", ordinal: 0, ts: null, callId: "call", name: "automations.list", input: null, locations: [], childThreadIds: [], id: "tool", title: "codex_apps: automations.list", kind: "mcp",
    status: "completed", turnId: "1", content: [], output: { structuredContent: body } };
  return renderToStaticMarkup(<AutomationTimeline value={{ items: [call, msg], origin }}>
    <AutomationMessage value={msg}><AutomationDraft value={draft}><AutomationCard id={requested}/></AutomationDraft></AutomationMessage>
  </AutomationTimeline>);
}
describe("scheduled-task presentation", () => {
  it("labels a completed native snapshot, orders list rows, and offers only the appropriate drafts", () => {
    const draft=vi.fn(), src={automations:[{id,title:"First",schedule_status:"active"},{id:"Automation_second",title:"Second",schedule_status:"paused"},{id:"Automation_done",title:"Done",schedule_status:"finished"}]};
    const out=render(src,null,draft);
    expect(out.match(/<details/g)).toHaveLength(3);
    expect(out.indexOf("First")).toBeLessThan(out.indexOf("Second"));
    expect(out).toContain("automation.snapshot");expect(out).toContain("automation.pause");expect(out).toContain("automation.resume");
    expect(out.match(/automation.check/g)).toHaveLength(3);expect(draft).not.toHaveBeenCalled();
    expect(render(src,id)).not.toContain("<button");
  });
  it("distinguishes a genuinely empty result from missing details and preserves the ID", () => {
    expect(render({automations:[]},null)).toContain("automation.empty");
    const missing=render(null,id,vi.fn());
    expect(missing).toContain(id);expect(missing).toContain("automation.missing");
    expect(missing).toContain("automation.check");expect(missing).not.toContain("automation.pause");
  });
  it("converts absolute timestamps once, uses the recorded zone, and preserves unzoned wall times", () => {
    const time="2026-12-27T00:15:00Z",zone="Asia/Shanghai";
    expect(runTime(time,zone,"en-GB")).toMatch(/08:15:00.*Asia\/Shanghai/);
    expect(runTime(time,"UTC","en-GB")).toMatch(/00:15:00.*UTC/);
    expect(runTime("2026-12-27T08:15:00",zone,"en-GB")).toContain("08:15:00");
    expect(runTime(time,"Invalid/Zone","en-GB")).toBe(time);
  });
});
