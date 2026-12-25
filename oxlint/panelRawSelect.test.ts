import { describe } from "vitest";

import { panelRawSelect } from "./panelRawSelect.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelRawSelect, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-raw-select", () => {
  rule.invalid("catches a chain", `h.select.class("h-8").children(h.option("a"));`);
  rule.invalid("catches a direct call", `h.select(h.option("a"));`);
  rule.valid("allows the view function", `SelectField(h, { key: "format", props: { options } });`);
  rule.valid("allows names that only look alike", `h.props.select; model.select;`);
});
