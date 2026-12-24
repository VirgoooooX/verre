import { expect, it } from "vitest";
import type { ConfigOption } from "~/api/types";
import type { Translate } from "~/i18n";
import { zh } from "~/i18n/zh";
import { en, type MessageKey } from "~/i18n/en";
import { optionText, prepare, recordedLabel } from "./optionChoices";

const t: Translate = key => key in zh ? zh[key as MessageKey] : key;
const option = (category: ConfigOption["category"], name: string, value: string): ConfigOption => ({
  id: category, name: category, description: null, category, currentValue: value,
  choices: [{ value, name, description: null, group: null, danger: false }],
});

it("localizes known choice wording without changing native IDs, model names or danger", () => {
  const mode = option("mode", "Full access", ":danger-full-access");
  expect(prepare(mode, t)[0]).toMatchObject({ value: ":danger-full-access", label: zh["option.fullAccess"], danger: true });
  expect(prepare(option("model", "Auto", "auto"), t)[0]!.label).toBe("Auto");
  expect(prepare(option("mode", "Quick Spec", "quick-spec"), t)[0]!.label).toBe("Quick Spec");
  expect(recordedLabel(undefined, "xhigh", t)).toBe(zh["option.xhigh"]);
  expect(optionText(t, "Sandbox profile")).toBe(zh["option.sandboxProfile"]);
  const wording = Object.entries(en).filter(([key]) => key.startsWith("option.")).map(([, value]) => value.toLowerCase());
  expect(new Set(wording).size).toBe(wording.length);
});
