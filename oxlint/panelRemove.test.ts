import { describe } from "vitest";

import { panelRemove } from "./panelRemove.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelRemove, { filename: "fixture.tsx" });
describe("alloco/panel-remove", () => {
  rule.invalid("rejects a word alone", '<GatedButton gate={gate} size="xs">Remove</GatedButton>');
  rule.invalid("reads words in their own element", "<Button><span>Delete policy</span></Button>");
  rule.invalid(
    "rejects a hand-made bin",
    '<Button aria-label="Delete backup"><Icon name="trash" /></Button>',
  );
  rule.invalid(
    "rejects a × that removes",
    '<Button aria-label={`Remove ${name}`}><Icon name="close" /></Button>',
  );
  rule.invalid(
    "rejects a menu entry without its bin",
    'const entry = { key: "delete", label: "Delete…", onSelect };',
  );
  rule.valid("allows a bin before the word", '<Button><Icon name="trash" />Revoke</Button>');
  rule.valid("allows a × that clears", '<Button aria-label="Clear"><Icon name="close" /></Button>');
  rule.valid(
    "allows a chip that unticks itself",
    '<Button aria-label={`Remove ${name}`}><span>{name}</span><Icon name="close" /></Button>',
  );
  rule.valid(
    "allows a menu entry with its bin",
    'const entry = { key: "delete", label: "Delete…", icon: "trash", onSelect };',
  );
  rule.valid("leaves other words alone", "<Button>Restore removed files</Button>");
});
