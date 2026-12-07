import { describe } from "vitest";

import { noManualMemo } from "./noManualMemo.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noManualMemo, {
  filename: "fixture.tsx",
});

describe("alloco/no-manual-memo", () => {
  rule.valid("allows plain derived values", `const total = items.length * 2;`);

  rule.valid(
    'allows "use no memo" with a reason above',
    `function PhoneItem({ row }) {
  // TanStack Table v9 mutates row in place; compiled reads of row.getIsExpanded() go stale.
  "use no memo";
  return row.getIsExpanded();
}`,
  );

  rule.valid(
    'allows "use no memo" with a trailing reason',
    `function PhoneItem({ row }) { "use no memo"; // TanStack Table v9 row is interior-mutable
  return null; }`,
  );

  rule.valid("allows other React members", `const ref = React.useRef(null);`);

  rule.valid("allows other directives", `function Panel() { "use client"; return null; }`);

  rule.invalid(
    'reports a "use memo" directive',
    `function useTotal(items) { "use memo"; return items.length; }`,
  );

  rule.invalid("reports useMemo", `const total = useMemo(() => items.length, [items]);`);

  rule.invalid("reports useCallback", `const onClick = useCallback(() => save(), []);`);

  rule.invalid(
    "reports React.useMemo",
    `const total = React.useMemo(() => items.length, [items]);`,
  );

  rule.invalid('reports "use no memo"', `function Panel() { "use no memo"; return null; }`);

  rule.invalid('reports a module-level "use no forget"', `"use no forget";\nexport const a = 1;`);

  rule.valid("allows the same text as a string value", `const label = "use no memo";`);
});
