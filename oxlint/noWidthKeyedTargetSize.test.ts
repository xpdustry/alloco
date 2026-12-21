import { describe } from "vitest";

import { noWidthKeyedTargetSize } from "./noWidthKeyedTargetSize.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noWidthKeyedTargetSize, { filename: "fixture.tsx" });
describe("alloco/no-width-keyed-target-size", () => {
  rule.invalid("catches a phone-only height", '<Button className="max-md:h-10" />');
  rule.invalid("catches mobile-first sizing", '<button className="h-10 md:h-8" />');
  rule.invalid("catches member triggers", '<Disclosure.Trigger className="max-md:min-h-11" />');
  rule.invalid(
    "checks conditional classes",
    '<Link className={cn("px-1", wide && "md:size-8")} />',
  );
  rule.invalid("catches reaching into controls", '<div className="max-md:[&_button]:min-h-10" />');
  rule.invalid("catches important sizes", '<SelectTrigger className="max-md:!h-10 max-md:h-9!" />');
  rule.invalid("catches every breakpoint", '<Button className="sm:h-8 max-lg:size-10" />');
  rule.invalid("catches arbitrary breakpoints", '<Button className="max-[50rem]:h-10" />');
  rule.invalid("catches the shell", '<Button className="phone:h-11 desk:size-8" />');
  rule.invalid("catches interactive roles", '<div role="button" className="max-md:h-10" />');
  rule.invalid("catches reaching into links", '<nav className="max-md:[&_a]:min-h-11" />');
  rule.invalid("catches narrow widths", '<Button className="max-md:w-8 md:min-w-[40px]" />');
  rule.invalid(
    "checks cva recipes",
    'const buttonVariants = cva("h-8", { variants: { size: { sm: "max-md:h-9" } } });',
  );
  rule.invalid("checks class constants", 'const PATH_CONTROL = "h-8 md:h-7";');
  rule.invalid("checks constants reaching into controls", 'const ROW = "max-md:[&_button]:h-10";');
  rule.invalid("catches a second pointer", '<div className="any-pointer-coarse:h-11" />');
  rule.valid("allows sizing by the pointer", '<Button className="pointer-coarse:h-11" />');
  rule.valid("allows container queries", '<Button className="@max-md:w-8 @md:h-7" />');
  rule.valid("allows layout widths", '<Button className="max-md:w-full! md:w-1/2" />');
  rule.valid("allows column widths", '<Button className="w-full md:w-60 md:min-w-[12rem]" />');
  rule.valid("allows plain roles", '<div role="group" className="max-md:h-10" />');
  rule.valid("allows layout constants", 'const PANE = "max-md:min-h-96 md:h-8";');
  rule.valid("allows layout containers", '<div className="max-md:min-h-96 md:h-8" />');
  rule.valid("allows icon sizes inside", '<Menu className="md:[&_svg]:size-3.5" />');
  rule.valid("allows type and spacing", '<Input className="max-md:text-base md:px-2" />');
});
