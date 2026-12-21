import { describe } from "vitest";

import { panelTone } from "./panelTone.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelTone, { filename: "fixture.tsx" });
describe("alloco/panel-tone", () => {
  rule.invalid("rejects amber text", '<p className="text-xs text-amber-300">Careful</p>', [
    /Callout tone="warning"/u,
  ]);
  rule.invalid("rejects tinted yellow behind a variant", 'cn("hover:bg-yellow-500/20", x)');
  rule.invalid("rejects a trailing important modifier", '<p className="text-amber-300!" />');
  rule.invalid("rejects an amber border in a template", "const look = `border-amber-400 ${x}`;");
  rule.invalid(
    "rejects a hand-mixed warning surface",
    '<div className="rounded-md border border-warning/30 bg-warning/10 px-3" />',
    [/bg-warning-surface and border-warning-border/u],
  );
  rule.invalid("rejects importing the primitive", 'import { Alert } from "../ui/reui/alert.tsx";', [
    /ui\/Callout\.tsx/u,
  ]);
  rule.valid(
    "allows the tone tokens",
    '<div className="border border-warning-border bg-warning-surface text-warning-foreground" />',
  );
  rule.valid(
    "allows a tint without its own edge",
    '<span className="bg-warning/12 text-warning" />',
  );
  rule.valid("leaves other hues alone", '<span className="text-sky-300 bg-emerald-500/10" />');
  rule.valid("leaves copy alone", "<p>Paint it amber-300 if you like</p>");
  rule.valid("allows Callout", 'import { Callout } from "../ui/Callout.tsx";');
});
