import { describe } from "vitest";

import { panelSurface } from "./panelSurface.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelSurface, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-surface", () => {
  rule.invalid("catches a dialog element", `h.dialog.children("Hi");`, [/Use Dialog/u]);
  rule.invalid("catches a dialog role", `h.div.class("p-4").attr("role", "alertdialog");`);
  rule.invalid("catches details", `h.details(h.summary("More"));`, [/Use Disclosure/u]);
  rule.invalid(
    "catches a local fold once, wherever the chain sets it",
    `h.div.attrs({ "aria-expanded": open }).class("p-1").children("More");`,
    [/Use Disclosure/u],
  );
  rule.valid(
    "allows a menu trigger and a combobox",
    `h.a.attr("aria-expanded", open).attr("aria-haspopup", "menu");
     h.input.attrs({ role: "combobox", "aria-expanded": "true" });`,
  );
  rule.valid(
    "leaves branches to the tree",
    `h.div.attrs({ role: "treeitem", "aria-expanded": open });`,
  );
});
