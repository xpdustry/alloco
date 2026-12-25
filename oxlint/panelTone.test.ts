import { describe } from "vitest";

import { panelTone } from "./panelTone.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelTone, { filename: "fixture.ts" });
describe("alloco/panel-tone", () => {
  rule.invalid("rejects amber text", `h.p.class("text-xs text-amber-300").children("Careful");`, [
    /Callout with tone "warning"/u,
  ]);
  rule.invalid("rejects tinted yellow behind a variant", 'cn("hover:bg-yellow-500/20", x)');
  rule.invalid("rejects a trailing important modifier", `h.p.class("text-amber-300!");`);
  rule.invalid("rejects an amber border in a template", "const look = `border-amber-400 ${x}`;");
  rule.invalid(
    "rejects a hand-mixed warning surface",
    `h.div.class("rounded-md border border-warning/30 bg-warning/10 px-3");`,
    [/bg-warning-surface and border-warning-border/u],
  );
  rule.valid(
    "allows the tone tokens",
    `h.div.class("border border-warning-border bg-warning-surface text-warning-foreground");`,
  );
  rule.valid("allows a tint without its own edge", `h.span.class("bg-warning/12 text-warning");`);
  rule.valid("leaves other hues alone", `h.span.class("text-sky-300 bg-emerald-500/10");`);
  rule.valid("leaves copy alone", `h.p("Paint it amber-300 if you like");`);
});
