import { panelSurface } from "./panelSurface.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelSurface, { filename: "fixture.tsx" });
rule.invalid("catches unanimated details", "<details><summary>More</summary></details>");
rule.invalid("catches a local toggle", "<Button aria-expanded={open} />");
rule.invalid("checks literal expressions", '<div role={"alertdialog"} />');
rule.invalid("catches native modals", "<dialog />");
rule.invalid("catches imitation modals", '<div role="dialog" />');
rule.valid("permits disclosure composition", "<Disclosure.Trigger render={<Button />} />");
rule.valid("leaves branches to the tree", '<div role="treeitem" aria-expanded={open} />');
rule.valid("permits menu buttons", '<button aria-expanded={open} aria-haspopup="menu" />');
