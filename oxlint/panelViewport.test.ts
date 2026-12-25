import { panelViewport } from "./panelViewport.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelViewport, { filename: "fixture.ts" });
rule.invalid("catches a head under the phone's header", `h.th.class("sticky top-0 z-10");`, [
  /top-screen/u,
]);
rule.invalid("looks past variants", `h.div.class(cn("phone:sticky phone:top-0", x));`);
rule.invalid("catches a bar of its own at the foot", `h.div.class("fixed inset-x-0 bottom-4");`, [
  /--floor/u,
]);
rule.invalid("catches the height Safari shrinks", "const room = window.innerHeight - 80;");
rule.invalid("catches a view transition", "document.startViewTransition(() => go());");
rule.valid("permits the frame's own edge", `h.th.class("sticky top-screen z-10");`);
rule.valid("permits what sticks inside a card", `h.div.class("sticky bottom-0 left-4");`);
rule.valid("permits what covers the screen", `h.div.class("fixed inset-0");`);
rule.valid("permits the layout height", "document.documentElement.clientHeight");
