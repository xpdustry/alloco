import { describe } from "vitest";

import { noWidthKeyedTargetSize } from "./noWidthKeyedTargetSize.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noWidthKeyedTargetSize, { filename: "fixture.ts" });
describe("alloco/no-width-keyed-target-size", () => {
  rule.invalid("catches a phone-only height", `Button(h, { className: "max-md:h-10" });`);
  rule.invalid("catches mobile-first sizing", `h.button.class("h-10 md:h-8");`);
  rule.invalid(
    "catches member triggers",
    `DisclosureTrigger(h, { className: "max-md:min-h-11" });`,
  );
  rule.invalid(
    "checks conditional classes",
    `Link(h, { className: cn("px-1", wide && "md:size-8") });`,
  );
  rule.invalid("catches reaching into controls", `h.div.class("max-md:[&_button]:min-h-10");`);
  rule.invalid(
    "catches important sizes",
    `SelectTrigger(h, { className: "max-md:!h-10 max-md:h-9!" });`,
  );
  rule.invalid("catches every breakpoint", `Button(h, { className: "sm:h-8 max-lg:size-10" });`);
  rule.invalid("catches arbitrary breakpoints", `Button(h, { className: "max-[50rem]:h-10" });`);
  rule.invalid("catches the shell", `Button(h, { className: "phone:h-11 desk:size-8" });`);
  rule.invalid("catches interactive roles", `h.div.class("max-md:h-10").attr("role", "button");`);
  rule.invalid("catches reaching into links", `h.nav.class("max-md:[&_a]:min-h-11");`);
  rule.invalid("catches narrow widths", `Button(h, { className: "max-md:w-8 md:min-w-[40px]" });`);
  rule.invalid("checks maps of sizes", 'const BUTTON_SIZES = { sm: "max-md:h-9", md: "h-8" };');
  rule.invalid("checks class constants", 'const PATH_CONTROL = "h-8 md:h-7";');
  rule.invalid("checks constants reaching into controls", 'const ROW = "max-md:[&_button]:h-10";');
  rule.invalid("catches a second pointer", `h.div.class("any-pointer-coarse:h-11");`);
  rule.valid("allows sizing by the pointer", `Button(h, { className: "pointer-coarse:h-11" });`);
  rule.valid("allows container queries", `Button(h, { className: "@max-md:w-8 @md:h-7" });`);
  rule.valid("allows layout widths", `Button(h, { className: "max-md:w-full! md:w-1/2" });`);
  rule.valid(
    "allows column widths",
    `Button(h, { className: "w-full md:w-60 md:min-w-[12rem]" });`,
  );
  rule.valid("allows plain roles", `h.div.class("max-md:h-10").attr("role", "group");`);
  rule.valid("allows layout constants", 'const PANE = "max-md:min-h-96 md:h-8";');
  rule.valid("allows layout containers", `h.div.class("max-md:min-h-96 md:h-8");`);
  rule.valid("allows icon sizes inside", `Menu(h, { className: "md:[&_svg]:size-3.5" });`);
  rule.valid("allows type and spacing", `Input(h, { className: "max-md:text-base md:px-2" });`);
  rule.invalid("catches a link", `h.a.class("flex", "md:h-8").attr("href", to);`);
  rule.invalid("reads a role set later", `h.div.class("sm:size-8").attrs({ role: "tab" });`);
  rule.invalid("catches a part", `dialog.close(ButtonShape(h)).class("phone:h-11");`);
  rule.invalid("catches an option", `Button(h, { className: "md:h-8" });`);
  rule.invalid(
    "catches a component's props",
    `GatedButton(h, { props: { label: "Save", gate, className: "md:h-6" } });`,
  );
  rule.valid(
    "allows a component's pointer sizing",
    `GatedButton(h, { props: { label: "Save", gate, className: "pointer-coarse:h-11" } });`,
  );
  rule.valid("allows layout", `h.div.class("md:h-8 sm:w-72"); h.a.class("pointer-coarse:h-11");`);
});
