import { describe } from "vitest";

import { panelRemove } from "./panelRemove.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelRemove, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-remove", () => {
  rule.invalid("wants the trash icon", `Button(h, { children: ["Delete server"] });`, [/trash/u]);
  rule.invalid(
    "keeps × for closing",
    `Button(h, { size: "icon", label: "Remove port", children: [Icon(h, "close")] });`,
    [/× closes/u],
  );
  rule.invalid(
    "wants it in a menu too",
    `const entry = { value: "delete", label: "Delete", icon: "close" };`,
    [/menu entry/u],
  );
  rule.valid(
    "allows a removal with its icon",
    `Button(h, { children: [Icon(h, "trash"), "Delete"] });
     const entry = { value: "delete", label: "Delete", icon: "trash" };`,
  );
  rule.valid(
    "allows closing",
    `Button(h, { size: "icon", label: "Close", children: [Icon(h, "close")] });`,
  );
  rule.invalid(
    "wants it in a menu entry without an icon",
    `const entry = { key: "delete", label: "Delete…", onSelect };`,
  );
  rule.valid("leaves other words alone", `Button(h, { children: ["Restore removed files"] });`);
});
