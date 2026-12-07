import { describe } from "vitest";

import { noUnreasonedStateSync } from "./noUnreasonedStateSync.ts";
import { ruleHarness } from "./ruleHarness.ts";

const lint = (filename: string) => ruleHarness(noUnreasonedStateSync, { filename });

const component = lint("apps/web/src/Panel.tsx");

describe("alloco/no-unreasoned-state-sync", () => {
  component.invalid(
    "reports every effect hook, including member calls",
    `import React, { useEffect } from "react";
export function Panel() {
  useEffect(() => {}, []);
  React.useLayoutEffect(() => {});
  React.useInsertionEffect(() => {});
  return null;
}
`,
    3,
  );

  component.valid(
    "ignores comments, strings and lookalike names",
    `// useEffect(() => {}) in a comment
/* React.useLayoutEffect(() => {}) */
const label = "useEffect(() => {})";
const pipeline = Effect.matchCauseEffect(effect, {});
const alias = useEffect;
`,
  );

  // Suppressions are oxlint's own: RuleTester does not apply them, so `pnpm lint` covers that path.

  for (const filename of [
    "apps/web/src/Panel.test.tsx",
    "apps/web/src/Panel.spec.tsx",
    "apps/web/tests/Panel.tsx",
  ]) {
    lint(filename).valid(
      `skips ${filename}`,
      `export function Panel() { useEffect(() => {}); return null; }`,
    );
  }
});
