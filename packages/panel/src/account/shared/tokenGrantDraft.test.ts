import { Access, BuiltInRoles, Ids, Permissions } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { placesOf, type TokenGrant } from "./grantPlaces.ts";
import {
  draftsOfGrants,
  everywhereWith,
  grantedOn,
  grantsOfDrafts,
  keptOn,
  shownOf,
  startDrafts,
  withPermissions,
} from "./tokenGrantDraft.ts";

const ORG = Access.orgScope(Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5a"));
const OTHER = Access.orgScope(Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5b"));
const UNKNOWN = Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t5r");

const permissionsOfRole = (_scope: string, role: string) => {
  const found = BuiltInRoles.ALL_ROLES.find((each) => each.id === role);
  return found === undefined ? undefined : new Set(found.permissions);
};

const VIEWER = permissionsOfRole(ORG, Access.VIEWER_ROLE_ID) ?? new Set();

describe("token drafts", () => {
  it("gives back exactly the grants it was made from, even a permission its role already gives", () => {
    const grants: ReadonlyArray<TokenGrant> = [
      { scope: ORG, roleId: Access.OPERATOR_ROLE_ID },
      { scope: ORG, permission: "settings.read" },
      { scope: ORG, permission: "network.manage" },
      { scope: "node", roleId: Access.NODE_VIEWER_ROLE_ID },
    ];
    const drafts = draftsOfGrants(grants);
    expect(grantsOfDrafts(drafts)).toEqual(grants);
    const [first] = drafts;
    if (first === undefined) throw new Error("no draft");
    const shown = shownOf(first, permissionsOfRole);
    expect([...shown.permissions]).toEqual(
      expect.arrayContaining(["files.write", "settings.read", "network.manage"]),
    );
  });

  it("keeps a role it cannot read as its scope's role", () => {
    const unknown = { scope: OTHER, roleId: UNKNOWN };
    const beside = { scope: OTHER, permission: "files.read" } as const;
    const drafts = draftsOfGrants([unknown, beside]);
    expect(grantsOfDrafts(drafts)).toEqual([unknown, beside]);
    const [other] = drafts;
    if (other === undefined) throw new Error("no draft");
    expect(shownOf(other, permissionsOfRole)).toMatchObject({
      role: UNKNOWN,
      rolePermissions: undefined,
    });
  });

  it("adds a permission beside the role, and sets the scope by hand below it", () => {
    const [draft] = draftsOfGrants([{ scope: ORG, roleId: Access.VIEWER_ROLE_ID }]);
    if (draft === undefined) throw new Error("no draft");
    const show = (each: typeof draft) => shownOf(each, permissionsOfRole);
    const raised = withPermissions(show(draft), new Set([...VIEWER, "files.write"]));
    expect(grantsOfDrafts([raised])).toEqual([
      { scope: ORG, roleId: Access.VIEWER_ROLE_ID },
      { scope: ORG, permission: "files.write" },
    ]);
    expect(grantsOfDrafts([withPermissions(show(raised), VIEWER)])).toEqual([
      { scope: ORG, roleId: Access.VIEWER_ROLE_ID },
    ]);
    const lowered = withPermissions(
      show(raised),
      new Set([...show(raised).permissions].filter((id) => id !== "console.read")),
    );
    expect(lowered.role).toBeNull();
    expect(grantsOfDrafts([lowered])).toEqual(
      ["files.read", "files.write", "settings.read", "members.read"].map((permission) => ({
        scope: ORG,
        permission,
      })),
    );
  });

  it("shows what a role gives now, not what it gave when the form opened", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const drafts = draftsOfGrants([custom]);
    const [draft] = drafts;
    if (draft === undefined) throw new Error("no draft");
    const now = new Set(["settings.write", "power.control"] as const);
    expect(grantedOn(shownOf(draft, () => now))).toEqual([
      "power.control",
      "settings.read",
      "settings.write",
    ]);
    expect(grantsOfDrafts(drafts)).toEqual([custom]);
  });

  it("keeps a role that stops being listed, and holds what is set there beside it", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const [draft] = draftsOfGrants([custom]);
    if (draft === undefined) throw new Error("no draft");
    const gone = shownOf(draft, () => undefined);
    expect(gone.rolePermissions).toBeUndefined();
    expect(grantsOfDrafts([withPermissions(gone, new Set(["files.read"]))])).toEqual([
      custom,
      { scope: ORG, permission: "files.read" },
    ]);
  });

  it("names as extra only what is held beside a role and not through it", () => {
    const [draft] = draftsOfGrants([
      { scope: ORG, roleId: Access.OPERATOR_ROLE_ID },
      { scope: ORG, permission: "settings.read" },
      { scope: ORG, permission: "network.manage" },
    ]);
    if (draft === undefined) throw new Error("no draft");
    expect(shownOf(draft, permissionsOfRole).extras).toEqual(["network.manage"]);
  });

  it("keeps an explicit grant the role also gives while something else changes", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const forward = { scope: ORG, permission: "network.forward" } as const;
    const [draft] = draftsOfGrants([custom, forward]);
    if (draft === undefined) throw new Error("no draft");
    const role = () => new Set(["network.forward", "console.read"] as const);
    const shown = shownOf(draft, role);
    const next = withPermissions(shown, new Set([...shown.permissions, "power.control"]));
    expect(grantsOfDrafts([next])).toEqual([
      custom,
      forward,
      { scope: ORG, permission: "power.control" },
    ]);
  });

  it("holds a place by its floor alone, and drops the floor once anything else brings it", () => {
    const sees = { scope: ORG, permission: "status.read" } as const;
    const [draft] = draftsOfGrants([sees]);
    if (draft === undefined) throw new Error("no draft");
    const shown = shownOf(draft, permissionsOfRole);
    expect(grantedOn(shown)).toEqual(["status.read"]);
    expect(grantsOfDrafts([withPermissions(shown, new Set(["console.read"]))])).toEqual([
      { scope: ORG, permission: "console.read" },
    ]);
    const [following] = draftsOfGrants([{ scope: ORG, roleId: Access.VIEWER_ROLE_ID }, sees]);
    if (following === undefined) throw new Error("no draft");
    expect(grantedOn(shownOf(following, permissionsOfRole))).not.toContain("status.read");
  });

  it("drops a permission of the node a role gives anywhere but the node", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const [draft] = draftsOfGrants([custom]);
    if (draft === undefined) throw new Error("no draft");
    const shown = shownOf(
      draft,
      () => new Set(["node.read", "files.read", "people.manage"] as const),
    );
    expect(grantedOn(shown)).toEqual(["files.read"]);
    expect(shown.rolePermissions?.has("node.read")).toBe(false);
  });

  it("shows only what reaches the place, and leaves a place left alone as it was stored", () => {
    const unit = "unit:unt_01kbx6z1yq8wqz3y3m2v9n4t5d";
    const grants: ReadonlyArray<TokenGrant> = [
      { scope: unit, roleId: Access.OWNER_ROLE_ID },
      { scope: unit, permission: "projects.manage" },
      { scope: ORG, permission: "node.access" },
      { scope: "unit:unt_01kbx6z1yq8wqz3y3m2v9n4t5e", permission: "servers.create" },
    ];
    const drafts = draftsOfGrants(grants);
    expect(grantsOfDrafts(drafts)).toEqual(grants);
    const [owned, below, seen] = drafts.map((draft) =>
      grantedOn(shownOf(draft, permissionsOfRole)),
    );
    expect(owned).toEqual(
      owned?.filter((id) => Permissions.permissionOf(id).reach === "unit") ?? "nothing",
    );
    expect(owned).toContain("servers.delete");
    expect(below).toEqual(["members.read"]);
    expect(seen).toEqual(["status.read"]);
  });

  it("sends what it keeps on a changed place as it was stored, never what that includes as new", () => {
    const exec = { scope: ORG, permission: "console.exec" } as const;
    const access = { scope: ORG, permission: "node.access" } as const;
    const custom = { scope: OTHER, roleId: UNKNOWN };
    const role = () => new Set(["console.read", "files.read"] as const);
    const [draft, followed] = draftsOfGrants([exec, access, custom]);
    if (draft === undefined || followed === undefined) throw new Error("no draft");
    const add = (each: typeof draft) => {
      const shown = shownOf(each, role);
      return withPermissions(shown, new Set([...shown.permissions, "network.manage"]));
    };
    expect(grantsOfDrafts([add(draft)])).toEqual([
      exec,
      access,
      { scope: ORG, permission: "network.manage" },
    ]);
    expect(grantsOfDrafts([add(followed)])).toEqual([
      custom,
      { scope: OTHER, permission: "network.manage" },
    ]);
    expect(keptOn(shownOf(add(draft), role))).toContain("console.send");
    expect(keptOn(shownOf(add(draft), role))).not.toContain("network.manage");
    expect(keptOn(shownOf(add(followed), role))).toEqual(role());
    const shown = shownOf(draft, role);
    const less = withPermissions(
      shown,
      new Set([...shown.permissions].filter((id) => id !== "console.exec")),
    );
    expect(grantsOfDrafts([less])).not.toContainEqual(exec);
    expect(grantsOfDrafts([less])).toContainEqual({ scope: ORG, permission: "console.send" });
    expect(keptOn(shownOf(less, role))).not.toContain("console.send");
  });

  it("gives back the grants as stored once a tick is undone, one that includes others too", () => {
    const grants: ReadonlyArray<TokenGrant> = [{ scope: ORG, permission: "files.write" }];
    const [draft] = draftsOfGrants(grants);
    if (draft === undefined) throw new Error("no draft");
    const shown = shownOf(draft, permissionsOfRole);
    const more = withPermissions(shown, new Set([...shown.permissions, "power.control"]));
    const back = withPermissions(shownOf(more, permissionsOfRole), shown.permissions);
    expect(grantsOfDrafts([more])).toEqual([
      ...grants,
      { scope: ORG, permission: "power.control" },
    ]);
    expect(grantsOfDrafts([back])).toEqual(grants);
  });

  it("sees a place held by its floor alone again once what was ticked there is taken away", () => {
    const sees = { scope: ORG, permission: "status.read" } as const;
    const [draft] = draftsOfGrants([sees]);
    if (draft === undefined) throw new Error("no draft");
    const show = (each: typeof draft) => shownOf(each, permissionsOfRole);
    const more = withPermissions(show(draft), new Set(["console.read"]));
    const back = withPermissions(show(more), new Set());
    expect(grantsOfDrafts([back])).toEqual([sees]);
    expect(grantsOfDrafts([withPermissions(show(back), new Set())])).toEqual([]);
  });
});

describe("where a new token starts", () => {
  const ACME = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6a");
  const BETA = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t6b");
  const GAMES = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t6c");
  const WEB = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t6d");
  const SITE = Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t6e");
  const places = placesOf(
    [
      { id: ACME, name: "acme" },
      { id: BETA, name: "beta" },
    ],
    (org) => (org === ACME ? [{ id: GAMES, name: "games" }] : [{ id: WEB, name: "web" }]),
    (project) => (project === WEB ? [{ id: SITE, name: "site" }] : []),
    true,
  );
  const VIEWER = Access.VIEWER_ROLE_ID;
  const start = (
    held: ReadonlyArray<string>,
    { role = VIEWER, settled = true }: { role?: Ids.RoleId; settled?: boolean } = {},
  ) =>
    startDrafts(
      places,
      (scope, asked) => asked === role && held.includes(scope),
      () => settled,
    )?.map((draft) => [draft.scope, draft.role]);

  it("starts on the widest places held, the node before what is in it", () => {
    expect(start(["node", Access.orgScope(ACME)])).toEqual([["node", VIEWER]]);
    expect(
      start([Access.orgScope(ACME), Access.projectScope(GAMES), Access.unitScope(SITE)]),
    ).toEqual([
      [Access.orgScope(ACME), VIEWER],
      [Access.unitScope(SITE), VIEWER],
    ]);
    expect(start([Access.projectScope(GAMES)])).toEqual([[Access.projectScope(GAMES), VIEWER]]);
  });

  it("falls back to Node Viewer, and is empty when nothing is held", () => {
    const role = Access.NODE_VIEWER_ROLE_ID;
    expect(start(["node"], { role })).toEqual([["node", role]]);
    expect(start([])).toEqual([]);
  });

  it("gives a role only where it may be given", () => {
    const mayGive = (scope: string, role: string) =>
      scope === Access.orgScope(ACME) ||
      (role === VIEWER && scope === Access.orgScope(BETA)) ||
      (role === Access.OPERATOR_ROLE_ID && scope === Access.unitScope(SITE));
    const scopesWith = (role: Ids.RoleId) =>
      everywhereWith(places, role, mayGive, () => true)?.map(({ scope }) => scope);
    expect(scopesWith(VIEWER)).toEqual([Access.orgScope(ACME), Access.orgScope(BETA)]);
    expect(scopesWith(Access.OPERATOR_ROLE_ID)).toEqual([
      Access.orgScope(ACME),
      Access.unitScope(SITE),
    ]);
  });

  it("waits for the node's answer, and for what a place it may not read holds", () => {
    expect(
      startDrafts(
        places,
        () => undefined,
        () => true,
      ),
    ).toBeUndefined();
    expect(start([Access.projectScope(GAMES)], { settled: false })).toBeUndefined();
    expect(start(["node"], { settled: false })).toEqual([["node", VIEWER]]);
  });
});
