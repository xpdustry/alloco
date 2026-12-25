import { describe } from "vitest";

import { panelMotion } from "./panelMotion.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelMotion, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-motion", () => {
  rule.invalid("catches a class", `h.div.class("flex", open && "transition-transform");`);
  rule.invalid("catches an option", `Badge(h, { className: "animate-pulse" });`);
  rule.valid(
    "reads every argument of one call",
    `h.div.class("animate-in", "motion-reduce:animate-none!");`,
  );
  rule.valid("allows a change of colour", `h.a.class("transition-colors");`);
  rule.invalid(
    "names the class that respects the preference",
    `h.i.class("size-4 transition-transform");`,
    [/Write motion-safe:transition-transform/u],
  );
  rule.invalid("catches everything that moves", `h.div.class(cn("h-full transition-all", ink));`);
  rule.invalid("reads listed properties", `h.div.class("transition-[left,opacity]");`);
  rule.invalid("reads a class constant", `const ROW = "flex transition-transform";`);
  rule.invalid(
    "wants the answer for the same kind of motion",
    `h.div.class("animate-spin transition-transform motion-reduce:transition-none");`,
  );
  rule.valid("allows motion for those who want it", `h.i.class("motion-safe:transition-all");`);
  rule.valid(
    "leaves colours and fades alone",
    `h.i.class("after:transition-opacity transition-[background-color,opacity]");`,
  );
});
