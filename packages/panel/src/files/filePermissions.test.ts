import { assert, describe, it } from "@effect/vitest";

import { permissionsOf } from "./EntryPermissions.ts";

describe("permissionsOf", () => {
  it("says who can do what", () => {
    assert.deepInclude(permissionsOf({ mode: "0644", type: "file" }), {
      summary: "Others can read",
      symbols: "rw-r--r--",
      classes: [
        { who: "Owner", rights: "Read, write" },
        { who: "Group", rights: "Read" },
        { who: "Others", rights: "Read" },
      ],
    });
  });

  it("tells a private folder and a shared one apart", () => {
    assert.strictEqual(permissionsOf({ mode: "0700", type: "directory" })?.summary, "Owner only");
    assert.strictEqual(
      permissionsOf({ mode: "0777", type: "directory" })?.summary,
      "Others can write",
    );
  });
});
