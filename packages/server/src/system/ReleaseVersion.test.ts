import { assert, describe, it } from "@effect/vitest";

import { parseVersion } from "./ReleaseVersion.ts";

describe("ReleaseVersion", () => {
  it("reads a development build", () => {
    assert.deepStrictEqual(parseVersion("2026.12.123-dev"), {
      year: 2026,
      month: 12,
      build: 123,
      dev: true,
    });
  });
});
