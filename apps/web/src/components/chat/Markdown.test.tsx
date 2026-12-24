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
