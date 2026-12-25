import { describe } from "vitest";

import { noNativeTitleTooltip } from "./noNativeTitleTooltip.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noNativeTitleTooltip, {
  filename: "packages/panel/src/server/Example.ts",
});

describe("alloco/no-native-title-tooltip", () => {
  rule.invalid("catches attr", `h.span.class("truncate").attr("title", path).children(path);`);
  rule.invalid("catches attrs", `h.div.attrs({ role: "group", title: "Actions" });`);
  rule.invalid("catches a kit part", `menu.trigger(h.button).attr("title", "More");`);
  rule.invalid("catches a view function", `Link(h, to).attr("title", "Open");`);
  rule.valid("allows a frame's name", `h.iframe.attr("title", "Map").attr("src", url);`);
  rule.valid("allows a title option", `Page(h, { title: "Fleet" }); dialog.title(h.h2);`);
  rule.valid("allows other attributes", `h.div.attr("data-title", name).attrs({ role: "tab" });`);
  rule.valid("allows document.title", `document.title = "Thread";`);
});
