import { assert, describe, it } from "vitest";

import { closed, NODE_ONLY, PERMISSION_IDS, permissionOf, sorted } from "./Permissions.ts";

describe("Permissions", () => {
  it("brings what a command in the container reads and changes with running one", () => {
    assert.deepStrictEqual(sorted(closed(["console.exec"])), [
      "console.read",
      "console.send",
      "console.exec",
      "files.read",
      "files.write",
      "settings.read",
      "settings.write",
      "secrets.manage",
    ]);
    assert.isFalse(closed(["settings.write"]).has("secrets.manage"), "editing settings is less");
    assert.isFalse(closed(["secrets.manage"]).has("settings.write"));
  });

  it("includes nothing of the node in what an organisation's role may hold", () => {
    for (const id of PERMISSION_IDS) {
      if (NODE_ONLY.has(id)) continue;
      assert.isFalse(
        permissionOf(id).includes.some((included) => NODE_ONLY.has(included)),
        id,
      );
    }
  });
});
