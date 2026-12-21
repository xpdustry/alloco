import { panelViewport } from "./panelViewport.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelViewport, { filename: "fixture.tsx" });
rule.invalid("catches a head under the phone's header", '<th className="sticky top-0 z-10" />', [
  /top-screen/u,
]);
rule.invalid("looks past variants", '<div className={cn("phone:sticky phone:top-0", x)} />');
rule.invalid(
  "catches a bar of its own at the foot",
  '<div className="fixed inset-x-0 bottom-4" />',
  [/--floor/u],
);
rule.invalid("catches the height Safari shrinks", "const room = window.innerHeight - 80;");
rule.invalid("catches a view transition", "document.startViewTransition(() => go());");
rule.valid("permits the frame's own edge", '<th className="sticky top-screen z-10" />');
rule.valid("permits what sticks inside a card", '<div className="sticky bottom-0 left-4" />');
rule.valid("permits what covers the screen", '<div className="fixed inset-0" />');
rule.valid("permits the layout height", "document.documentElement.clientHeight");
