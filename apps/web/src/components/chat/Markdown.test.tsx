import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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
