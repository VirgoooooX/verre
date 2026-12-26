import { describe, expect, it } from "vitest";
import type { Item, ItemOf } from "~/api/types";
import { answerMarkdown, lexMarkdown } from "~/components/chat/math";
import { findAutomations, parseAutomation } from "./automation";

const key = "Automation_example-1";
const directive = (json: unknown) => "\uE200genui\uE202" + JSON.stringify(json) + "\uE201";
const single = directive({ display_automation: { automation_id: key } });
const list = directive({ list_automations: {} });
const message = { id: "message", type: "agent_message", text: single, turnId: "turn", streaming: false } as ItemOf<"agent_message">;
type Call = ItemOf<"tool_call">;
const row = { id: key, title: "Review build", is_enabled: true, schedule_status: "paused", default_timezone: "Asia/Shanghai", next_run_time: "2026-12-27T00:30:00Z" };
const origin = (id: string) => ({ threadId: id.startsWith("other:") ? "codex:other" : "codex:active" });
function call(body: unknown, fields: Partial<Call> = {}): Call {
  return { type: "tool_call", id: "call", title: "codex_apps: automations.create", turnId: "turn",
    kind: "mcp", status: "completed", content: [], output: { structuredContent: { structuredContent: body } }, ...fields } as Call;
}
function resolve(items: Item[], id: string | null = key, msg = message) {
  return findAutomations([...items, msg], msg, id, origin);
}
describe("Codex scheduling snapshots", () => {
  it("recognizes native single/list directives, never ordinary or malformed Markdown", () => {
    expect(parseAutomation(single)?.automationId).toBe(key);
    expect(parseAutomation(list)?.automationId).toBe(null);
    expect(parseAutomation(directive({ display_automation: { automation_id: "../task" } }))).toBeUndefined();
    expect(parseAutomation(directive({ list_automations: { other: true } }))).toBeUndefined();
    expect(lexMarkdown(single)[0]?.type).not.toBe("automation");
    expect(lexMarkdown(single, true)[0]?.type).toBe("automation");
    expect(lexMarkdown("    " + single, true)[0]?.type).toBe("code");
    expect(lexMarkdown("~~~\n" + single + "\n~~~", true)[0]?.type).toBe("code");
    expect(answerMarkdown(single)).toContain(key);
  });
  it("hides incomplete streamed markers only outside literal code and restores unknown tokens", () => {
    const partial = single.slice(0, -1);
    expect(lexMarkdown("before\n\n" + partial, true, true).at(-1)?.type).toBe("pendingAutomation");
    expect(lexMarkdown(partial, true, false)[0]?.type).not.toBe("pendingAutomation");
    expect(lexMarkdown("~~~\n" + partial, true, true)[0]?.raw).toContain(partial);
    expect(lexMarkdown(single, true, true)[0]?.type).toBe("automation");
  });
  it("uses the last eligible same-turn, same-member, same-ID result and native status", () => {
    const good = call({ success: true, automation: row });
    const bad = [
      call({ automation: { ...row, title: "wrong member" } }, { id: "other:call" }),
      call({ automation: { ...row, title: "wrong turn" } }, { turnId: "other" }),
      call({ automation: { ...row, id: "Automation_other" } }),
      call({ automation: row }, { title: "other: automations.peek" }), call({ automation: row }, { kind: "other" }),
      call({ automation: row }, { status: "failed" }), call({ success: false, automation: row }),
      call({}, { output: { isError: true, structuredContent: { automation: row } } }),
    ];
    expect(resolve([good,...bad]).tasks?.[0]).toMatchObject({ id: key, title: row.title, status: "paused", next: row.next_run_time, zone: row.default_timezone });
    expect(resolve(bad)).toEqual({});
    expect(findAutomations([good,message],message,key,() => ({threadId:"pi:active"}))).toEqual({});
    expect(resolve([good,{ type: "turn_end", id: "end" } as Item])).toEqual({});
  });
  it("distinguishes missing details, an empty native list, an omitted result, and duplicates", () => {
    const c = (automations: unknown[]) => call({ automations }, { title: "codex_apps: automations.list" });
    expect(resolve([], null)).toEqual({});
    expect(resolve([c([])], null)).toEqual({tasks:[]});
    const omitted = call({}, { id: "native-body", content: [{type: "omitted"}] as Call["content"] });
    expect(resolve([omitted])).toEqual({pending:"native-body"});
    expect(resolve([c([]),omitted],null)).toEqual({tasks:[]});
    expect(resolve([c([row,row,{...row,id:"Automation_two",schedule_status:"finished"}])],null).tasks?.map((x)=>[x.id,x.status]))
      .toEqual([[key,"paused"],["Automation_two","finished"]]);
  });
});
