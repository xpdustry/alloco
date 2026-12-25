import { describe } from "vitest";

import { requireSuppressionReason } from "./requireSuppressionReason.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(requireSuppressionReason);

describe("alloco/require-suppression-reason", () => {
  rule.valid(
    "allows a directive with a -- reason",
    `
      // oxlint-disable-next-line no-control-regex -- ANSI sequences start with ESC.
      const ansi = /\\x1b\\[/;
      /* eslint-disable no-console -- this script reports to the terminal */
    `,
  );

  rule.valid(
    "allows a directive explained by the comment above",
    `
      // This script reports to the terminal.
      // oxlint-disable-next-line no-console
      console.log("done");
    `,
  );

  rule.valid(
    "allows stacked directives under one explanation",
    `
      // The fixture is invalid on purpose.
      // @ts-expect-error
      // oxlint-disable-next-line no-unused-vars
      const value: number = "text";
    `,
  );

  rule.valid(
    "allows a TypeScript directive followed by its reason",
    `
      // @ts-expect-error the fixture passes a string on purpose
      const count: number = "text";
    `,
  );

  rule.valid("ignores enable directives", `/* oxlint-enable no-console */`);

  rule.invalid(
    "reports a lint directive without a reason",
    `
      // oxlint-disable-next-line no-control-regex
      const ansi = /\\x1b\\[/;
    `,
  );

  rule.invalid(
    "reports a file-level directive without a reason",
    `/* oxlint-disable eslint/no-useless-escape */`,
  );

  rule.invalid(
    "reports a TypeScript directive without a reason",
    `
      // @ts-expect-error
      const count: number = "text";
    `,
  );

  rule.invalid(
    "does not count a comment separated by a blank line",
    `
      // This script reports to the terminal.

      // oxlint-disable-next-line no-console
      console.log("done");
    `,
  );

  rule.valid(
    "allows an empty comment line between the reason and the directive",
    `
      // This script reports to the terminal.
      //
      // oxlint-disable-next-line no-console
      console.log("done");
    `,
  );

  rule.invalid(
    "does not count an empty comment above",
    `
      //
      /* */
      // oxlint-disable-next-line no-console
      console.log("done");
    `,
  );

  rule.invalid(
    "does not count a trailing comment on the code line above",
    `
      const first = 1; // the first value
      const second = 2; // oxlint-disable-line no-unused-vars
    `,
  );
});
