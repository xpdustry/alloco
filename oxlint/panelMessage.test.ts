import { describe } from "vitest";

import { panelMessage } from "./panelMessage.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelMessage, { filename: "fixture.ts" });
describe("alloco/panel-message", () => {
  rule.invalid(
    "rejects the warning that started this rule",
    `h.div
      .class("col-span-full min-w-0 break-words py-2 text-sm text-warning-foreground")
      .children(
        Runtime.interruptedFiles(volume),
        " Restore a backup or review with ",
        h.code.children(\`alloco volume accept-files \${volume.id}\`),
        ".",
      );`,
    [/Use Callout/u],
  );
  rule.invalid(
    "rejects two sentences in a tone",
    `h.p.class("text-xs", "text-destructive").children("It failed. Try again.");`,
    [/Use Callout/u],
  );
  rule.invalid(
    "rejects a sentence for a title",
    `Callout(h, { tone: "warning", title: "None allowed: nobody can create a server from a recipe in this organisation." });`,
    [/A title says/u],
  );
  rule.invalid(
    "rejects a paragraph as a hint",
    `InlineCallout(h, { tone: "note", text: "This node does not manage a gateway, and none answered. Routes for servers and the panel sync once one can be reached." });`,
    [/An inline hint/u],
  );
  rule.invalid(
    "rejects a command inside a sentence",
    "const fix = `Run alloco volume get ${id}, then retry.`;",
    [/CopyValue/u],
  );
  rule.valid(
    "allows a title, a sentence and a button",
    `Callout(h, { tone: "warning", title: "The restore did not finish", children: ["Its servers stay stopped until you restore a backup."] });`,
  );
  rule.valid(
    "allows a short field error",
    `h.p.class("text-xs text-destructive-foreground").children("This name is already in use.");`,
  );
  rule.valid(
    "allows a short hint",
    `InlineCallout(h, { tone: "warning", text: "This changed while you were editing. Reload to discard your edits and start again." });`,
  );
  rule.valid(
    "allows a command to copy",
    `CopyValue(h, { props: { text: "docker logs --tail 50 alloco-updater", what: "Command" } });`,
  );
  rule.valid("leaves plain text alone", `h.p("Alloco updates itself. It restarts once.");`);
});
