import type { Rule } from "@oxlint/plugins";
import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester();

interface HarnessOptions {
  /** Filename passed to oxlint; the extension also selects the parser (for example `.tsx` for JSX). */
  readonly filename?: string;
}

/**
 * Wraps oxlint's in-process `RuleTester` in t3code's `valid`/`invalid` API so ported suites run
 * without spawning a process per case.
 */
export const ruleHarness = (rule: Rule, options: HarnessOptions = {}) => {
  const filename = options.filename ?? "fixture.ts";
  return {
    valid: (name: string, code: string) =>
      tester.run(name, rule, { valid: [{ name, code, filename }], invalid: [] }),
    /** `errors` is either the expected report count or the patterns each message must match. */
    invalid: (name: string, code: string, errors: number | ReadonlyArray<RegExp | string> = 1) =>
      tester.run(name, rule, {
        valid: [],
        invalid: [
          {
            name,
            code,
            filename,
            errors: typeof errors === "number" ? errors : [...errors],
          },
        ],
      }),
  };
};
