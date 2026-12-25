import { describe } from "vitest";

import { panelRawButton } from "./panelRawButton.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelRawButton, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-raw-button", () => {
  rule.invalid("catches a chain", `h.button.class("h-8").on("click", Message.Clicked());`);
  rule.invalid("catches a direct call", `h.button("Save");`);
  rule.invalid("catches a part's element", `menu.trigger({ element: h.button.class("p-2") });`);
  rule.valid("allows the view function", `Button(h, { children: ["Save"] });`);
  rule.valid("allows names that only look alike", `h.props.button; HtmlLocator.role("button");`);
});
