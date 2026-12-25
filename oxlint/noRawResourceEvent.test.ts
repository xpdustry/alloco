import { describe } from "vitest";

import { noRawResourceEvent } from "./noRawResourceEvent.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noRawResourceEvent, {
  filename: "packages/server/src/catalog/ProjectService.ts",
});

describe("alloco/no-raw-resource-event", () => {
  rule.valid(
    "allows the shared draft builders",
    'const events = [resourceChanged(scope, "project", id), resourceDeleted(scope, "unit", unit)];',
  );

  rule.valid("allows comparing an event's type", 'if (event.type === "resource.changed") {}');

  rule.valid("allows other event types", 'const draft = { type: "unit.state", scope };');

  rule.invalid(
    "reports a hand-built resource.changed draft",
    'const draft = { type: "resource.changed", scope, payload: { kind: "project", id } };',
  );

  rule.invalid(
    "reports a hand-built resource.deleted draft with a quoted key",
    'const draft = { "type": "resource.deleted", scope, payload };',
  );
});
