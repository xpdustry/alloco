import { BuiltInRoles, TokenExtension } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { type Change, comesWithPicked, planExtension, repicked, slotOf } from "./extension.ts";
import type { TokenGrant } from "./grants.ts";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5c";
const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5d";
const TOKEN = "tok_01kbx6z1yq8wqz3y3m2v9n4t5e";

const additions = (...add: ReadonlyArray<string>) => {
  const query = new URLSearchParams(add.map((each) => ["add", each]));
  const extension = TokenExtension.parse(`/account/tokens/${TOKEN}`, `?${query.toString()}`);
  if (extension === undefined) throw new Error("The link does not parse.");
  return extension.add;
};

/** The built-in roles, as anyone reads them; every other role cannot be read. */
const permissionsOfRole = (_scope: string, role: string) => {
  const found = BuiltInRoles.ALL_ROLES.find((each) => each.id === role);
  return found === undefined ? undefined : new Set(found.permissions);
};

const OPERATOR: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_00000000000000000000000002" };

describe("planExtension", () => {
  it("adds a permission the token lacks beside the grants it keeps", () => {
    const plan = planExtension(
      [OPERATOR],
      additions(`settings.write:${UNIT}`, "node.read"),
      permissionsOfRole,
    );
    // Editing settings comes with reading them: it is added too, and said so.
    expect(plan.changes.map((change) => [change.addition.permission, change.with])).toEqual([
      ["settings.write", []],
      ["node.read", []],
      ["settings.read", ["settings.write"]],
    ]);
    expect(plan.changes.map((change) => change.state)).toEqual(["new", "new", "new"]);
    expect(plan.adds).toBe(true);
    expect(plan.grants).toEqual([
      OPERATOR,
      { scope: `unit:${UNIT}`, permission: "settings.write" },
      { scope: "node", permission: "node.read" },
      { scope: `unit:${UNIT}`, permission: "settings.read" },
    ]);
  });

  it("changes nothing a token already holds, through what a granted permission includes", () => {
    const held: TokenGrant = { scope: "node", permission: "node.settings" };
    const plan = planExtension([held], additions("node.read"), permissionsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "held" })]);
    expect(plan.adds).toBe(false);
    expect(plan.grants).toEqual([held]);
  });

  it("counts what the token holds through its role on that scope", () => {
    const viewer: TokenGrant = { scope: `org:${ORG}`, roleId: BuiltInRoles.VIEWER_ROLE_ID };
    const plan = planExtension(
      [viewer],
      additions(`files.read:${ORG}`, `settings.write:${ORG}`),
      permissionsOfRole,
    );
    expect(plan.changes.map((change) => change.state)).toEqual(["held", "new"]);
    expect(plan.grants).toEqual([viewer, { scope: `org:${ORG}`, permission: "settings.write" }]);
  });

  it("does not claim a token holds nothing under a role it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_01kbx6z1yq8wqz3y3m2v9n4t5r" };
    const plan = planExtension([custom], additions(`settings.read:${ORG}`), permissionsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "unknown" })]);
    expect(plan.grants).toEqual([custom, { scope: `org:${ORG}`, permission: "settings.read" }]);
  });

  it("still counts a permission held beside a role it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_01kbx6z1yq8wqz3y3m2v9n4t5r" };
    const files: TokenGrant = { scope: `org:${ORG}`, permission: "files.write" };
    const plan = planExtension([custom, files], additions(`files.read:${ORG}`), permissionsOfRole);
    expect(plan.changes).toEqual([expect.objectContaining({ state: "held" })]);
    expect(plan.adds).toBe(false);
  });
});

describe("planExtension over the places that hold the one asked", () => {
  const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
  const covering = (scope: string) =>
    scope === `unit:${UNIT}` ? ["node", `org:${ORG}`, `project:${PROJECT}`, scope] : [scope];

  it("counts a role or a permission on the organisation or the node as held on a server in it", () => {
    const onServer = additions(`files.write:${UNIT}`, `servers.custom:${UNIT}`);
    const plan = planExtension([OPERATOR], onServer, permissionsOfRole, covering);
    // Operator on the organisation edits files there, so on every server in it.
    expect(plan.changes.map((change) => change.state)).toEqual(["held", "new"]);
    const nodeWide: TokenGrant = { scope: "node", permission: "servers.custom" };
    expect(
      planExtension([nodeWide], onServer, permissionsOfRole, covering).changes.map((c) => c.state),
    ).toEqual(["new", "held", "new"]);
    // A permission on a server says nothing of its project.
    const below: TokenGrant = { scope: `unit:${UNIT}`, permission: "files.write" };
    expect(
      planExtension([below], additions(`files.read:${PROJECT}`), permissionsOfRole, covering)
        .changes,
    ).toEqual([
      {
        addition: { permission: "files.read", scope: `project:${PROJECT}` },
        state: "new",
        with: [],
      },
    ]);
  });

  it("holds the floor wherever anything is held, and says unknown under a role it cannot read", () => {
    const custom: TokenGrant = { scope: `org:${ORG}`, roleId: "rol_custom" };
    expect(
      planExtension([custom], additions(`power.read:${UNIT}`), permissionsOfRole, covering)
        .changes[0]?.state,
    ).toBe("held");
    const plan = planExtension(
      [custom],
      additions(`power.control:${UNIT}`),
      permissionsOfRole,
      covering,
    );
    expect(plan.changes[0]?.state).toBe("unknown");
  });
});

describe("repicked", () => {
  const plan = planExtension(
    [],
    additions(`console.read:${UNIT}`, `console.send:${UNIT}`, `console.read:${ORG}`),
    permissionsOfRole,
  );
  const [read, send] = plan.changes;
  if (read === undefined || send === undefined) throw new Error("no changes");

  it("unticks every asked permission on the place that needs the one unticked", () => {
    expect([...repicked(plan.changes, new Set(), read, false)]).toEqual([
      slotOf(read.addition),
      slotOf(send.addition),
    ]);
  });

  it("ticks what the one ticked includes, on its place only", () => {
    const none = new Set(plan.changes.map((change) => slotOf(change.addition)));
    expect([...repicked(plan.changes, none, send, true)]).toEqual([`console.read@org:${ORG}`]);
  });
});

describe("comesWithPicked", () => {
  const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
  const covering = (scope: string) =>
    scope === `unit:${UNIT}` ? ["node", `org:${ORG}`, `project:${PROJECT}`, scope] : [scope];
  const changesOf = (...add: ReadonlyArray<string>) =>
    planExtension([], additions(...add), permissionsOfRole, covering).changes;
  const find = (changes: ReadonlyArray<Change>, slot: string) => {
    const found = changes.find((change) => slotOf(change.addition) === slot);
    if (found === undefined) throw new Error(`no ${slot}`);
    return found;
  };

  it("locks the second floor beside the first on its place, and unticks both together", () => {
    const changes = changesOf(`power.read:${ORG}`, `network.read:${ORG}`);
    const status = find(changes, `power.read@org:${ORG}`);
    const addresses = find(changes, `network.read@org:${ORG}`);
    // Either brings the other: the first ticked stands for both, and stays free to untick.
    expect(comesWithPicked(changes, status, covering)).toBe(false);
    expect(comesWithPicked(changes, addresses, covering)).toBe(true);
    expect(comesWithPicked([addresses], status, covering)).toBe(true);
    expect(comesWithPicked([addresses], addresses, covering)).toBe(false);
    expect([...repicked(changes, new Set(), status, false)]).toEqual([
      slotOf(status.addition),
      slotOf(addresses.addition),
    ]);
  });

  it("locks a server's floor while anything on a place holding it is ticked", () => {
    const changes = changesOf(`files.read:${ORG}`, `power.read:${UNIT}`);
    const files = find(changes, `files.read@org:${ORG}`);
    const status = find(changes, `power.read@unit:${UNIT}`);
    expect(comesWithPicked([files, status], status, covering)).toBe(true);
    expect(comesWithPicked([status], status, covering)).toBe(false);
    // A floor on the organisation sees it too, and so every server in it.
    const floors = changesOf(`network.read:${ORG}`, `power.read:${UNIT}`);
    expect(comesWithPicked(floors, find(floors, `power.read@unit:${UNIT}`), covering)).toBe(true);
  });

  it("locks by its own place alone where it cannot tell what holds it", () => {
    const changes = changesOf(`files.read:${ORG}`, `power.read:${UNIT}`);
    const status = find(changes, `power.read@unit:${UNIT}`);
    expect(comesWithPicked(changes, status, (scope) => ["node", scope])).toBe(false);
  });
});
