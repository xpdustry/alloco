import { describe } from "vitest";

import { panelDialog } from "./panelDialog.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelDialog, { filename: "packages/panel/src/server/Example.ts" });

describe("alloco/panel-dialog", () => {
  const save = `Button(h, { onPress: Message.ClickedSave(), children: ["Save"] })`;
  const cancel = `Button(h, { onPress: Message.ClickedCancel(), children: ["Cancel"] })`;
  rule.invalid(
    "catches a raw cancel beside an action",
    `Dialog(h, { footer: () => [${cancel}, ${save}] });`,
    [/DialogCancel/u],
  );
  rule.invalid(
    "sees through conditions",
    `Dialog(h, { footer: () => [busy ? null : ${cancel}, ready && ${save}] });`,
  );
  rule.invalid(
    "sees into a wrapper",
    `Dialog(h, { footer: () => [h.div.class("flex").children(${cancel}, ${save})] });`,
  );
  rule.valid(
    "allows the shared way out",
    `Dialog(h, { footer: (dialog) => [DialogCancel(h, dialog), ${save}] });`,
  );
  rule.valid("allows a lone button", `Dialog(h, { footer: () => [${cancel}] });`);
  rule.valid(
    "allows an answer",
    `Dialog(h, { footer: () => [Button(h, { onPress: Message.ClickedClose(), children: ["Done"] }), ${save}] });`,
  );
  rule.valid("leaves a page's own cancel alone", `h.div.children(${cancel}, ${save});`);
  rule.valid(
    "allows a pane's close glyph",
    `Dialog(h, { footer: () => [Button(h, { size: "icon", onPress: Message.ClickedClose() }), ${save}] });`,
  );
});
