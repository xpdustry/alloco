import { describe } from "vitest";

import { noCopyMarks } from "./panelCopy.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noCopyMarks, { filename: "packages/panel/src/Example.tsx" });

const EM_DASH = /No em dashes/u;
const MIDDLE_DOT = /No middle-dot chains/u;

describe("alloco/no-copy-marks", () => {
  rule.valid(
    "allows em dashes and middle dots in comments and regex literals",
    `
      // Parses titles like "Issue — Browser". None · Read · Write
      const title = /^ [–—-] \\S/u;
    `,
  );

  rule.valid("allows hyphens and en dashes", `const label = "Refresh failed - retry 1–2";`);

  rule.invalid(
    "reports an em dash in a string literal",
    `const label = "Refresh failed — retry";`,
    [EM_DASH],
  );

  rule.invalid("reports an em dash in a template literal", "const label = `${name} — ${kind}`;", [
    EM_DASH,
  ]);

  rule.invalid(
    "reports an em dash in JSX text",
    `const node = <p>Run a prompt — on an interval</p>;`,
    [EM_DASH],
  );

  rule.invalid("reports a middle dot in JSX text", `const node = <span aria-hidden>·</span>;`, [
    MIDDLE_DOT,
  ]);

  rule.invalid("reports a middle dot in a string literal", `const label = "alloco · 18:34";`, [
    MIDDLE_DOT,
  ]);

  rule.invalid("reports a middle dot in a template literal", "const label = `${name} · ${time}`;", [
    MIDDLE_DOT,
  ]);

  rule.invalid("reports each mark in one string", `const label = "a — b · c";`, [
    EM_DASH,
    MIDDLE_DOT,
  ]);
});
