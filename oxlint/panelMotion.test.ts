import { panelMotion } from "./panelMotion.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelMotion, { filename: "fixture.tsx" });
rule.invalid(
  "catches a chevron that turns for everyone",
  '<Icon className="size-4 transition-transform group-data-panel-open:rotate-90" />',
  [/Write motion-safe:transition-transform/u],
);
rule.invalid(
  "catches a bar that grows",
  '<div className={cn("h-full transition-all", view.ink)} />',
);
rule.invalid(
  "catches one branch of a class list",
  '<Icon className={cn(busy && "animate-spin")} />',
);
rule.invalid("reads listed properties", '<div className="transition-[left,opacity]" />');
rule.invalid("reads a class constant", 'const ROW = "flex transition-transform";');
rule.invalid(
  "wants the answer for the same kind of motion",
  '<div className="animate-spin transition-transform motion-reduce:transition-none" />',
);
rule.valid("permits motion for those who want it", '<i className="motion-safe:transition-all" />');
rule.valid(
  "accepts an answer in another part of the list",
  '<i className={cn("animate-spin", "motion-reduce:animate-none")} />',
);
rule.valid(
  "leaves colours and fades alone",
  '<i className="transition-colors after:transition-opacity transition-[background-color,opacity]" />',
);
