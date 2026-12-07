import { describe } from "vitest";

import { noMiddleDotCopy } from "./noMiddleDotCopy.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noMiddleDotCopy, { filename: "packages/panel/src/Example.tsx" });

describe("alloco/no-middle-dot-copy", () => {
  rule.valid("allows middle dots in comments", `// None · Read · Write\nconst a = 1;`);

  rule.invalid("reports JSX text", `const node = <span aria-hidden>·</span>;`);

  rule.invalid("reports a string literal", `const label = "alloco · 18:34";`);

  rule.invalid("reports a template literal", "const label = `${name} · ${time}`;");
});
