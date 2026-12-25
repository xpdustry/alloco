import { describe } from "vitest";

import { panelButton } from "./panelButton.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelButton, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-button", () => {
  rule.invalid(
    "wants a label on an icon button",
    `Button(h, { size: "toolbar-icon", children: [Icon(h, "close")] });`,
    [/Name icon buttons/u],
  );
  rule.invalid(
    "rejects a local height",
    `Button(h, { className: cn("flex-1", tall && "h-11"), children: ["Back"] });`,
    [/Pick one of its sizes/u],
  );
  rule.invalid(
    "rejects a toolbar height",
    `Button(h, { size: "toolbar", className: "pointer-coarse:h-10", children: ["Wrap"] });`,
    [/Toolbar controls own/u],
  );
  rule.invalid("rejects padding on a pane's bar", `PaneBar(h, "gap-1 px-4");`, [/PaneBar keeps/u]);
  rule.valid(
    "allows a named icon button",
    `Button(h, { size: "icon", label: "Close", children: [Icon(h, "close")] });`,
  );
  rule.invalid(
    "checks a gated button's own height",
    `GatedButton(h, { key: "save", props: { label: "Save", gate, className: "h-11" } });`,
    [/Pick one of its sizes/u],
  );
  rule.invalid(
    "checks a gated button in a toolbar",
    `GatedButton(h, { props: { label: "Wrap", gate, size: "toolbar", className: "pointer-coarse:h-10" } });`,
    [/Toolbar controls own/u],
  );
  rule.valid(
    "allows a gated button's layout",
    `GatedButton(h, { props: { label: "Add", gate, size: "icon", className: "ml-auto" } });`,
  );
  rule.valid(
    "trusts props that it cannot see",
    `GatedButton(h, { props: { gate, size: "icon", ...look } });`,
  );
  rule.valid("trusts options that it cannot see", `Button(h, { size: "icon", ...look });`);
  rule.valid("allows layout classes", `Button(h, { className: "ml-auto rounded-full" });`);
  rule.invalid(
    "checks conditional sizes and templates",
    'Button(h, { size: compact ? "toolbar" : "default", className: `h-10 ${color}` });',
    [/Toolbar controls own/u],
  );
  rule.invalid(
    "checks fallback classes",
    `Button(h, { size: "toolbar", className: "size-9" || other });`,
  );
  rule.invalid(
    "rejects a height for touch",
    `Button(h, { className: "pointer-coarse:min-h-11" });`,
  );
  rule.valid("allows a floor under content", `Button(h, { className: "h-auto min-h-12 py-3" });`);
  rule.valid("allows a wider target", `Button(h, { className: "pointer-coarse:min-w-11" });`);
  rule.valid(
    "allows child sizing",
    `Button(h, { size: "toolbar", className: "[&_svg]:size-4 *:size-4 sm:**:h-5 [>svg]:size-4" });`,
  );
  rule.valid("leaves unrelated view functions alone", `Thumbnail(h, { size: "icon" });`);
  rule.invalid("keeps a pane's bar at its shared height", `PaneBar(h, "h-14");`);
  rule.valid("allows a pane's bar its own gaps", `PaneBar(h, "justify-between gap-1");`);
});
