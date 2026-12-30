import { describe } from "vitest";

import { panelNotice } from "./panelNotice.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelNotice, { filename: "fixture.ts" });
describe("alloco/panel-notice", () => {
  rule.invalid(
    "rejects a message among a group's rows",
    `Group(h, { children: [failed ? h.div.class("p-4").children(Callout(h, { title })) : null] });`,
    [/`notices`/u],
  );
  rule.invalid(
    "rejects a read in a group's card",
    `TitledGroup(h, { children: ReadState(h, read) });`,
    [/`groupRead`/u],
  );
  rule.valid(
    "allows a message above the card",
    `Group(h, { notices: [Callout(h, {})], children: [] });`,
  );
  rule.valid(
    "leaves a message of one row to that row",
    `Group(h, { children: [WideRow(h, { children: [Callout(h, {})] })] });`,
  );
});
