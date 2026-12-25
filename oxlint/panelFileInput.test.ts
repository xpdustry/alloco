import { describe } from "vitest";

import { panelFileInput } from "./panelFileInput.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelFileInput, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-file-input", () => {
  rule.invalid("catches one attribute", `h.input.attr("type", "file").on("change", pick);`);
  rule.invalid("catches several attributes", `h.input.attrs({ type: "file", accept: ".zip" });`);
  rule.invalid("catches a choice of types", `h.input.attrs({ type: asks ? "file" : "text" });`);
  rule.invalid("catches hidden: undefined", `h.input.attrs({ type: "file", hidden: undefined });`);
  rule.invalid(
    "catches one that is hidden only sometimes",
    `h.input.attrs({ type: "file", hidden: busy ? "" : undefined });`,
  );
  rule.invalid(
    "reads the last value a chain sets",
    `h.input.attrs({ type: "file", hidden: "" }).attr("hidden", undefined);`,
  );
  rule.valid("allows a hidden one", `h.input.attrs({ type: "file", hidden: "" });`);
  rule.valid(
    "allows one that ends up hidden",
    `h.input.attr("hidden", undefined).attrs({ type: "file", hidden: "" });`,
  );
  rule.valid(
    "allows the view function",
    `HiddenFileInput(h, { of, label: "Recipe file", onPick });`,
  );
  rule.valid("allows other types", `h.input.attrs({ type: "text" });`);
});
