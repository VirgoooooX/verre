import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("./highlight", () => ({ useHighlighter: () => null }));
vi.mock("~/lib/desktopChrome", () => ({ canPickSystemFolder: () => false, pickSystemFolder: async () => null }));
vi.mock("~/api/client", () => ({ isMock: false, client: () => ({}) }));
vi.mock("~/state/prefs", () => ({
  usePrefs: Object.assign(() => false, { subscribe: () => () => {}, getState: () => ({ language: "en" }) }),
}));
vi.mock("~/i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("~/state/store", () => ({
  actions: {},
  useIsLocalDesktop: () => true,
  useStore: () => undefined,
}));
vi.mock("~/state/toast", () => ({ toast: { success: () => {} } }));

import { Markdown } from "./Markdown";
import { NativeImageThreadContext, ThreadCwdContext } from "./threadContext";

function render(text: string): string {
  return renderToStaticMarkup(<Markdown text={text} />);
}

describe("assistant image Markdown", () => {
  const view = (s: string, fileRefs = true) => renderToStaticMarkup(<Markdown text={s} fileRefs={fileRefs} agentMessage />);
  it("keeps original links, image order, and makes no requests while parsing", () => {
    const html = view("before [Compare](<L:/Shared/中文 图.PNG>) ![One](<L:/Shared/中文 图.PNG>) ![Two](https://images.example.com/two.webp) after");
    expect(html.match(/data-inline-image=/g)).toHaveLength(2);
    expect(html.indexOf("before")).toBeLessThan(html.indexOf("Compare"));
    expect(html.indexOf("One")).toBeLessThan(html.indexOf("Two"));
    expect(html).toContain("https://images.example.com/two.webp");
    expect(html).not.toMatch(/<img\b/);
  });
  it("keeps native generated image Chinese caption and original link, once per explicit image", () => {
    const thread = "codex:e9b7199b-593a-49f4-9739-dd841583c31d";
    const href = "C:/Users/Example/.codex/generated_images/e9b7199b-593a-49f4-9739-dd841583c31d/exec-5314eab6-d6a2-4675-88ea-9dbefddc7fc4.png";
    vi.stubGlobal("IntersectionObserver", class {});
    let html: string;
    try {
      html = renderToStaticMarkup(<NativeImageThreadContext value={thread}><ThreadCwdContext value="L:/Web/example">
        <Markdown text={"[查看原图]("+href+") ![三套设计方案]("+href+")"} agentMessage />
      </ThreadCwdContext></NativeImageThreadContext>);
    } finally { vi.unstubAllGlobals(); }
    expect(html.match(/data-inline-image=/g)).toHaveLength(1);
    expect(html).toContain("查看原图");
    expect(html).toContain("三套设计方案");
    expect(html).toContain("common.loading");
    expect(html).not.toContain("inlineImage.failed");
    expect(html).not.toMatch(/<img\b/);
  });
  it("renders project dot output and outside references directly and deduplicates equivalent Markdown links", () => {
    vi.stubGlobal("IntersectionObserver", class {});
    try {
      const html = renderToStaticMarkup(<NativeImageThreadContext value="pi:actual"><ThreadCwdContext value="L:/Web/Atmosphere Desktop">
        <Markdown text={"[原图](<L:/Web/Atmosphere Desktop/.run/sky-before-day.png>) ![before](./.run/sky-before-day.png) ![gone](<L:/Web/Atmosphere/Atmosphere-D1/png/atmosphere-2048.png>)"} agentMessage />
      </ThreadCwdContext></NativeImageThreadContext>);
      expect(html.match(/data-inline-image=/g)).toHaveLength(2);
      expect(html).toContain("原图");
      expect(html).toContain('data-image-alt="before"');
      expect(html).toContain("common.loading");
      expect(html).not.toContain("artifactImages.allow");
      expect(html).not.toContain("data-image-reason");
    } finally { vi.unstubAllGlobals(); }
  });
  it("fails closed without the actual originating native row", () => {
    const html = renderToStaticMarkup(<ThreadCwdContext value="L:/Web/demo">
      <Markdown text="![outside](<L:/Web/demo/.run/sky.png>)" agentMessage />
    </ThreadCwdContext>);
    expect(html).toContain('data-image-reason="source_unavailable"');
  });
  it("keeps code, release notes and document links inert; a linked image yields one preview", () => {
    expect(view("\x60![x](x.png)\x60\n\n\x60\x60\x60md\n![x](x.png)\n\x60\x60\x60\n\n[notes](guide.md)")).not.toContain("data-inline-image");
    expect(view("![x](a.png)", false)).not.toContain("data-inline-image");
    const linked = view("[![label](https://files.example.org/thumbnail.png)](https://example.com/full)");
    expect(linked.match(/data-inline-image=/g)).toHaveLength(1);
    expect(linked).toContain('href="https://example.com/full"');
    expect(view("[diagram](http://images.example.org/figure.PNG?v=2)")).toContain("data-inline-image");
    expect(view("https://images.example.org/figure.webp?a=b")).toContain("data-inline-image");
  });
});

describe("Markdown task lists", () => {
  it("renders tight task items with a single inline checkbox and no literal marker", () => {
    const html = render("- [ ] 电影走电影接口。\n- [x] 剧集走剧集接口。\n- [X] 大写勾选。");
    expect(html).toBe(
      '<div class="chat-markdown"><ul>' +
        '<li class="task-list-item"><input type="checkbox" readOnly=""/>电影走电影接口。</li>' +
        '<li class="task-list-item"><input type="checkbox" readOnly="" checked=""/>剧集走剧集接口。</li>' +
        '<li class="task-list-item"><input type="checkbox" readOnly="" checked=""/>大写勾选。</li>' +
        "</ul></div>",
    );
  });

  it("keeps the single checkbox inside the first paragraph of loose task items", () => {
    const html = render("- [ ] 第一项\n\n- [x] 第二项");
    expect(html).toBe(
      '<div class="chat-markdown"><ul>' +
        '<li class="task-list-item"><p><input type="checkbox" readOnly=""/>第一项</p></li>' +
        '<li class="task-list-item"><p><input type="checkbox" readOnly="" checked=""/>第二项</p></li>' +
        "</ul></div>",
    );
  });

  it("renders nested and ordered task lists without duplicating checkboxes", () => {
    const html = render("1. [x] 父项\n   - [ ] 子项");
    expect(html).toBe(
      '<div class="chat-markdown"><ol start="1">' +
        '<li class="task-list-item"><input type="checkbox" readOnly="" checked=""/>父项' +
        '<ul><li class="task-list-item"><input type="checkbox" readOnly=""/>子项</li></ul>' +
        "</li>" +
        "</ol></div>",
    );
  });

  it("preserves literal [ ] markers that are not GFM task items", () => {
    const html = render("- [ ]\n  非任务项");
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain("[ ]");
  });
});
