import { describe } from "vitest";

import { panelButton } from "./panelButton.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelButton, { filename: "fixture.tsx" });
describe("alloco/panel-button", () => {
  rule.invalid("rejects unlabeled icon buttons", '<Button size="icon-sm"><Plus /></Button>');
  rule.invalid("checks gated actions too", '<GatedButton size="toolbar-icon" gate={gate} />');
  rule.invalid(
    "catches touch-only sizing drift",
    '<Button size="toolbar" className="pointer-coarse:h-10" />',
  );
  rule.invalid(
    "checks conditional classes",
    '<Button size="toolbar" className={cn("px-2", touch && "h-10")} />',
  );
  rule.valid(
    "allows a responsive width and named icon",
    '<Button aria-label={name} size="toolbar-icon" className="@md/log:w-44" />',
  );
  rule.valid("allows descendant sizing", '<Button size="toolbar" className="[&_svg]:size-4" />');
  rule.valid("accepts a referenced label", '<Button size="icon" aria-labelledby="name" />');
  rule.valid("leaves unrelated components alone", '<Thumbnail size="icon" />');
});

describe("a height at the call site", () => {
  rule.invalid(
    "rejects a height for touch",
    '<Button size="xs" className="pointer-coarse:min-h-11" />',
    [/Pick one of its sizes/u],
  );
  rule.invalid("rejects a height without a size", '<Button className="h-11 flex-1">Back</Button>');
  rule.invalid(
    "rejects a square of its own",
    '<GatedButton size="icon-sm" aria-label={name} className={cn("size-9", ink)} />',
  );
  rule.valid("allows a floor under content", '<Button className="h-auto min-h-12 py-3" />');
  rule.valid("allows a wider target", '<Button size="xs" className="pointer-coarse:min-w-11" />');
});

describe("toolbar expressions", () => {
  rule.invalid(
    "checks conditional sizes and templates",
    '<Button size={compact ? "toolbar" : "default"} className={`h-10 ${color}`} />',
  );
  rule.invalid(
    "checks fallback classes",
    '<Button size={"toolbar"} className={"size-9" || other} />',
  );
  rule.valid(
    "allows child variants",
    '<Button size="toolbar" className="*:size-4 sm:**:h-5 [>svg]:size-4" />',
  );
});

describe("shared filter rows", () => {
  rule.invalid("rejects local heights", '<QuickFilter className="max-md:h-10" />');
  rule.invalid(
    "rejects resizing clear buttons",
    '<QuickFilter className={cn("flex-1", touch && "pointer-coarse:[&_button]:size-10")} />',
  );
  rule.invalid("keeps the picker at toolbar height", '<ViewPicker className="min-h-9" />');
  rule.invalid("keeps a pane's bar at its shared height", '<PaneBar className="h-14" />');
  rule.invalid("keeps a pane's bar at its shared padding", '<PaneBar className="gap-1 px-4" />');
  rule.valid("allows a pane's bar its own gaps", '<PaneBar className="justify-between gap-1" />');
  rule.valid(
    "allows filter layout and a named size",
    '<QuickFilter size="lg" className="w-full @md:max-w-56" />',
  );
  rule.valid(
    "allows responsive picker visibility",
    '<ViewPicker className="hidden md:@xl:flex" />',
  );
});
