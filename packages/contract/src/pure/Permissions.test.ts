import { assert, describe, it } from "vitest";

import {
  closed,
  FLOOR,
  GROUPS,
  labelOn,
  NODE_ONLY,
  PERMISSION_IDS,
  permissionOf,
  PERMISSIONS,
  sorted,
} from "./Permissions.ts";

describe("pure/Permissions", () => {
  it("lists 33 permissions in 8 groups, each group together and in order", () => {
    const groups = PERMISSIONS.map((each) => each.group);
    const listed = groups.filter((group, at) => group !== groups[at - 1]);
    assert.deepStrictEqual(
      listed,
      GROUPS.map(({ id }) => id),
    );
    assert.strictEqual(GROUPS.length, 8);
    assert.strictEqual(PERMISSION_IDS.length, 33);
    assert.deepStrictEqual(FLOOR, ["status.read"]);
  });

  it("says what a permission does where it is held", () => {
    const unit = "unit:unt_00000000000000000000000001";
    const org = "org:org_00000000000000000000000001";
    assert.deepStrictEqual(
      [org, unit, "node"].map((scope) => labelOn("members.read", scope)),
      [
        "View members, roles and invites",
        "View members, roles and invites",
        "View accounts, members, roles and invites",
      ],
    );
    assert.deepStrictEqual(
      [org, unit, "node"].map((scope) => labelOn("volumes.manage", scope)),
      [
        "Create, resize and mount volumes",
        "Resize and mount its volumes",
        "Create, resize and mount volumes",
      ],
    );
  });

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
