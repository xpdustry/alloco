import { describe } from "vitest";

import { panelPopupLook } from "./panelPopupLook.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelPopupLook, { filename: "packages/panel/src/org/Example.ts" });

describe("alloco/panel-popup-look", () => {
  rule.valid(
    "allows the shared looks",
    `popover.positioner(h.div.class(INFO_POSITIONER)).children(
       popover.popup(h.div.class(INFO_POPUP.note, "font-mono")).children("Hi"),
     );
     tooltip.positioner(h.div.class(TOOLTIP.positioner)).children(
       tooltip.popup(h.div.class(TOOLTIP.popup)).attr("data-slot", "tip"),
     );
     popover.popup(h.div.class(cn(INFO_POPUP.note, "gap-2")));
     popover.popup(h.div.class(INFO_POPUP[look]));`,
  );
  rule.invalid(
    "catches a positioner with its own classes",
    `popover.positioner(h.div.class("isolate z-50 m-0"));`,
    [/INFO_POSITIONER/u],
  );
  rule.invalid(
    "catches a shared positioner that changes its width",
    `popover.positioner(h.div.class(INFO_POSITIONER, "w-fit"));`,
    [/0px wide/u],
  );
  rule.invalid("catches an unstyled positioner", `popover.positioner(h.div);`);
  rule.invalid(
    "catches a popup with its own look",
    `popover.popup(h.div.class("z-50 w-fit rounded-lg bg-popover")).children("Hi");`,
    [/INFO_POPUP/u],
  );
  rule.invalid(
    "catches a popup that puts the shared look second",
    `tooltip.popup(h.div.class("w-fit", TOOLTIP.popup));`,
  );
});
