import { describe } from "vitest";

import { noPrivilegeCheckInTests } from "./noPrivilegeCheckInTests.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noPrivilegeCheckInTests);

describe("alloco/no-privilege-check-in-tests", () => {
  rule.valid(
    "allows reading the uid to own what a test makes",
    `
      import * as NodeProcess from "node:process";
      const owner = { uid: NodeProcess.getuid?.() ?? 0, gid: NodeProcess.getgid?.() ?? 0 };
      const self = \`\${process.getuid()}:\${process.getgid()}\`;
    `,
  );

  rule.valid(
    "allows comparing other values with 0",
    `
      const uid = process.getuid();
      const count = items.length;
      if (count === 0) {}
      if (uid === 1000) {}
    `,
  );

  rule.invalid(
    "reports an early return as root",
    `
      import * as NodeProcess from "node:process";
      if (NodeProcess.getuid?.() === 0) {}
    `,
  );

  rule.invalid(
    "reports a flag held in a const, with a fallback",
    `
      const asRoot = process.geteuid?.() === 0;
      const uid = process.getuid?.() ?? 0;
      if (uid !== 0) {}
    `,
    2,
  );

  rule.invalid(
    "reports the comparison either way round",
    `
      const root = 0 == process.getuid();
    `,
  );
});
