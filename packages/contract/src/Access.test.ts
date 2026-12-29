import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Ids from "./Ids.ts";
import * as Permissions from "./Permissions.ts";

const org = Ids.OrgId.make("org_01h455vb4pex5vsknk084sn02q");
const project = Ids.ProjectId.make("prj_01h455vb4pex5vsknk084sn02q");
const unit = Ids.UnitId.make("unt_01h455vb4pex5vsknk084sn02q");

const isScope = Schema.is(Access.Scope);

describe("Access", () => {
  it("keeps the node's own permissions to the node's built-in roles", () => {
    const has = (permissions: ReadonlyArray<string>, id: string) => permissions.includes(id);
    assert.deepStrictEqual(
      Object.fromEntries(
        Access.BUILT_IN_ROLES.map(({ permissions, id }) => [
          id,
          [
            has(permissions, "members.manage"),
            permissions.some((each) => Permissions.NODE_ONLY.has(each)),
          ],
        ]),
      ),
      {
        [Access.OWNER_ROLE_ID]: [true, false],
        [Access.HOST_ROLE_ID]: [false, false],
        [Access.MAINTAINER_ROLE_ID]: [true, false],
        [Access.OPERATOR_ROLE_ID]: [false, false],
        [Access.VIEWER_ROLE_ID]: [false, false],
        [Access.NODE_ADMIN_ROLE_ID]: [true, true],
        [Access.NODE_OPERATOR_ROLE_ID]: [false, true],
        [Access.NODE_VIEWER_ROLE_ID]: [false, true],
      },
    );
  });

  it("grants a permission by its catalog ID, and one of the node's on the node only", () => {
    assert.deepStrictEqual(Access.Permission.literals, Permissions.PERMISSION_IDS);
    const isGrant = Schema.is(Access.TokenPermissionGrant);
    assert.deepStrictEqual(
      Arr.map(
        [
          { scope: Access.NODE_SCOPE, permission: "people.manage" },
          { scope: Access.orgScope(org), permission: "people.manage" },
          { scope: Access.unitScope(unit), permission: "power.control" },
          { scope: Access.NODE_SCOPE, permission: "power.control" },
          { scope: Access.unitScope(unit), permission: "power" },
        ],
        isGrant,
      ),
      [true, false, true, true, false],
    );
  });

  it("takes passwords of 12 to 1024 characters, and plain usernames", () => {
    const taken = (schema: Schema.Codec<string>, ...texts: ReadonlyArray<string>) =>
      Arr.filter(texts, Schema.is(schema)).map((text) => text.length);
    const passwords = Arr.map([11, 12, 1024, 1025], (length) => "x".repeat(length));
    assert.deepStrictEqual(taken(Access.Password, ...passwords), [12, 1024]);
    const usernames = ["a", "ab", "x".repeat(32), "x".repeat(33), "Ab", "-ab", "a b", " ab"];
    assert.deepStrictEqual(taken(Access.Username, ...usernames), [2, 32]);
  });

  it("refuses a scope whose kind and id disagree", () => {
    // @ts-expect-error -- a unit scope requires a unit ID.
    const wrongUnit: Access.UnitScope = `unit:${org}`;
    // @ts-expect-error -- an organisation scope requires an organisation ID.
    const wrongOrg: Access.OrgScope = `org:${unit}`;
    // @ts-expect-error -- a project scope requires a project ID.
    const wrongProject: Access.ProjectScope = `project:${org}`;
    assert.deepStrictEqual(
      Arr.map(
        [
          wrongUnit,
          wrongOrg,
          wrongProject,
          `node:`,
          `person:${org}`,
          `org:`,
          `project:${project}x`,
        ],
        isScope,
      ),
      [false, false, false, false, false, false, false],
    );
  });
});
