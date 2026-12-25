import { describe } from "vitest";

import { panelCopyValue } from "./panelCopyValue.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelCopyValue, { filename: "fixture.ts" });

describe("alloco/panel-copy-value", () => {
  rule.invalid("rejects the clipboard", "void navigator.clipboard.writeText(text);");
  rule.invalid("rejects it behind a check", "globalThis.navigator?.clipboard?.writeText(text);");
  rule.invalid("rejects it destructured", "const { clipboard } = navigator;");
  rule.invalid("rejects the look", `h.button.class("copy-value px-2");`);
  rule.invalid("rejects its cursor in any state", `h.span.class(cn("hover:cursor-copy"));`);
  rule.invalid(
    "rejects restyling it from a row",
    `Tr(h, { className: "[&_.copy-value]:min-h-11" });`,
  );
  rule.invalid("rejects it in a template", "h.b.class(`copy-value ${tone}`);");
  rule.valid(
    "allows the component and a named action",
    'copy(path, "Path"); CopyValue(h, { text: path });',
  );
  rule.valid("allows room for touch", `Tr(h, { className: "copy-room" });`);
  rule.valid("allows a paste", 'event.clipboardData.getData("text/plain");');
});
