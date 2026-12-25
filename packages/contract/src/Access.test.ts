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
const isCheckRequest = Schema.is(Access.CheckRequest);

describe("Access", () => {
  it("spells a scope as its kind and id, and reads it back", () => {
    const scopes: ReadonlyArray<Access.Scope> = [
      Access.NODE_SCOPE,
      Access.orgScope(org),
      Access.projectScope(project),
      Access.unitScope(unit),
    ];
    assert.deepStrictEqual(scopes, ["node", `org:${org}`, `project:${project}`, `unit:${unit}`]);
    assert.deepStrictEqual(Arr.map(scopes, Access.parseScope), [
      { kind: "node" },
      { kind: "org", id: org },
      { kind: "project", id: project },
      { kind: "unit", id: unit },
    ]);
    assert.isTrue(Arr.every(scopes, isScope));
  });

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

  it("edits a token's name, its grants, or both, never nothing", () => {
    const isTokenUpdate = Schema.is(Access.TokenUpdate);
    const grants = [
      { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
      { scope: Access.NODE_SCOPE, permission: "node.settings" },
    ];
    assert.deepStrictEqual(
      Arr.map([{ name: "agent" }, { grants }, { name: "agent", grants: [] }, {}], isTokenUpdate),
      [true, true, true, false],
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

  it("asks every new token for an expiry: a date, or null for never", () => {
    const isMint = Schema.is(Schema.toType(Access.TokenMint));
    const decode = Schema.decodeUnknownOption(Access.TokenMint);
    const base = { name: "agent", grants: [] };
    assert.isTrue(decode({ ...base, expiresAt: "2027-06-30T00:00:00Z" })._tag === "Some");
    assert.isTrue(decode({ ...base, expiresAt: null })._tag === "Some");
    // Left out, it used to mean never without a word.
    assert.isTrue(decode(base)._tag === "None");
    assert.isFalse(isMint(base));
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

  it("carries budgets in binary units on the wire and in bytes at rest", () => {
    const budget = { cpuMillis: 1500, memoryMiB: 2048, diskMiB: 10_240 };
    const stored = Access.budgetToBytes(budget);
    assert.deepStrictEqual(stored, {
      cpuMillis: 1500,
      memoryBytes: 2_147_483_648,
      diskBytes: 10_737_418_240,
    });
    assert.deepStrictEqual(Access.budgetFromBytes(stored), budget);
  });

  it("leaves an unlimited budget unlimited on each axis, on the wire and at rest", () => {
    const isBudget = Schema.is(Access.Budget);
    const mixed = { cpuMillis: null, memoryMiB: 2048, diskMiB: null };
    assert.isTrue(isBudget(mixed));
    assert.isTrue(isBudget(Access.UNLIMITED_BUDGET));
    assert.isFalse(isBudget({ cpuMillis: -1, memoryMiB: null, diskMiB: null }));
    const stored = Access.budgetToBytes(mixed);
    assert.deepStrictEqual(stored, {
      cpuMillis: null,
      memoryBytes: 2_147_483_648,
      diskBytes: null,
    });
    assert.deepStrictEqual(Access.budgetFromBytes(stored), mixed);
    assert.deepStrictEqual(Access.budgetToBytes(Access.UNLIMITED_BUDGET), {
      cpuMillis: null,
      memoryBytes: null,
      diskBytes: null,
    });
  });

  it("accepts checks on any action with the targets it names", () => {
    assert.isTrue(
      isCheckRequest({
        checks: [
          { action: "power.restart", targets: { unit } },
          {
            action: "token.mint",
            targets: { grants: [{ scope: `org:${org}`, roleId: Access.VIEWER_ROLE_ID }] },
          },
          { action: "org.create", targets: {} },
        ],
      }),
    );
    assert.isFalse(isCheckRequest({ checks: [{ action: "power.explode", targets: { unit } }] }));
    assert.isFalse(
      isCheckRequest({ checks: [{ action: "power.restart", targets: { unit: org } }] }),
    );
  });
});
