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
    "rejects the same warning written another way",
    `const WARN = "text-warning-foreground";
    const TEXT = "Incomplete files from restore " + id + " since yesterday. Servers and backups are blocked.";
    h.p.class(WARN).children(TEXT);`,
    [/Use Callout/u],
  );
  rule.invalid(
    "rejects the panel's other warning colour",
    `h.p.class("text-attention").children("It failed. Try again.");`,
    [/Use Callout/u],
  );
  rule.invalid(
    "rejects a command inside a sentence",
    "h.p(`Run alloco volume get ${id}, then retry.`);",
    [/CopyValue/u],
  );
  rule.invalid(
    "rejects a command inside a callout",
    `Callout(h, { tone: "warning", title: "Files are incomplete", children: ["Restore a backup or review with ", h.code.children(\`alloco volume accept-files \${volume.id}\`)] });`,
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
  rule.valid(
    "leaves the names of programs and values alone",
    `h.p("The chmod command failed on this file."); h.p("Needs systemctl on the host."); h.p("Use \`true\` or \`false\` in YAML.");`,
  );
  rule.valid(
    "allows an abbreviation in a field error",
    `h.p.class("text-xs text-destructive").children("Use a valid host, e.g. example.com.");`,
  );
  rule.valid("leaves plain text alone", `h.p("Alloco updates itself. It restarts once.");`);
});
