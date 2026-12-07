import { describe } from "vitest";

import { noDomTestEnvironment } from "./noDomTestEnvironment.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noDomTestEnvironment);

describe("alloco/no-dom-test-environment", () => {
  rule.valid("allows browser tests", 'import { page } from "vite-plus/test/browser";');
  rule.valid("allows similarly named packages", 'import "jsdom-helper";');
  rule.invalid(
    "rejects line pragmas", // Split so vitest does not read the fixture as this file's own environment pragma.
    `// @vitest${"-"}environment jsdom\nexport {};`,
  );
  rule.invalid("rejects block pragmas for any environment", `/** @vitest${"-"}environment node */`);
  rule.valid(
    "ignores the pragma name inside strings",
    `it("rejects @vitest${"-"}environment pragmas", () => expect("@vitest${"-"}environment jsdom").toBeDefined());`,
  );
  rule.invalid("rejects jsdom imports", 'import { JSDOM } from "jsdom";');
  rule.invalid("rejects happy-dom imports", 'import "happy-dom";');
  rule.invalid("rejects emulator subpaths", 'import "jsdom/lib/api.js";');
  rule.invalid("rejects dynamic imports", 'const dom = import("happy-dom");');
  rule.invalid("rejects template imports", "const dom = import(`jsdom`);");
  rule.invalid("rejects CommonJS imports", 'const dom = require("jsdom");');
  rule.invalid("rejects TypeScript require imports", 'import dom = require("happy-dom");');
  rule.invalid("rejects re-exports", 'export { JSDOM } from "jsdom";');
});
