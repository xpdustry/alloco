import { describe } from "vitest";

import { noRawFileMode } from "./noRawFileMode.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noRawFileMode, {
  filename: "packages/server/src/storage/UnitFilesService.ts",
});

describe("alloco/no-raw-file-mode", () => {
  rule.valid(
    "allows a mode built from named slots",
    "const mode = FileMode.of({ owner: { r: true, w: true } });",
  );

  rule.valid("allows decimal and hex numbers", "const limit = 1024; const mask = 0xff;");

  rule.valid("allows octal text in strings", 'const shown = "0o644";');

  rule.invalid("reports a raw octal mode", "fs.chmod(file, 0o600);");

  rule.invalid("reports an upper-case octal prefix", "const mode = 0O755;");

  rule.invalid("reports a raw octal mask", "const open = (info.mode & 0o077) === 0;");

  rule.invalid(
    "reports every octal in an expression",
    "const mode = directory ? 0o755 : 0o644;",
    2,
  );
});
