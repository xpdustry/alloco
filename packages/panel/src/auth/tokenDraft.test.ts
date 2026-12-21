import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { placesOf, type TokenGrant } from "./grants.ts";
import {
  draftsOfGrants,
  grantedOn,
  grantsOfDrafts,
  keptOn,
  shownOf,
  startDrafts,
  withPermissions,
} from "./tokenDraft.ts";

const ORG = "org:org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const OTHER = "org:org_01kbx6z1yq8wqz3y3m2v9n4t5b";
const UNKNOWN = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";

const permissionsOfRole = (_scope: string, role: string) => {
  const found = BuiltInRoles.ALL_ROLES.find((each) => each.id === role);
  return found === undefined ? undefined : new Set(found.permissions);
};

const VIEWER = permissionsOfRole(ORG, BuiltInRoles.VIEWER_ROLE_ID) ?? new Set();

describe("token drafts", () => {
  it("gives back exactly the grants it was made from, even a permission its role already gives", () => {
    const grants: ReadonlyArray<TokenGrant> = [
      { scope: ORG, roleId: BuiltInRoles.OPERATOR_ROLE_ID },
      { scope: ORG, permission: "settings.read" },
      { scope: ORG, permission: "network.manage" },
      { scope: "node", roleId: BuiltInRoles.NODE_VIEWER_ROLE_ID },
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
    const [draft] = draftsOfGrants([{ scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID }]);
    if (draft === undefined) throw new Error("no draft");
    const show = (each: typeof draft) => shownOf(each, permissionsOfRole);
    const raised = withPermissions(show(draft), new Set([...VIEWER, "files.write"]));
    expect(grantsOfDrafts([raised])).toEqual([
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      { scope: ORG, permission: "files.write" },
    ]);
    expect(grantsOfDrafts([withPermissions(show(raised), VIEWER)])).toEqual([
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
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
      { scope: ORG, roleId: BuiltInRoles.OPERATOR_ROLE_ID },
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
    // Should the role later stop forwarding, the token still does.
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
    // Beside a role, the floor comes with the role.
    const [following] = draftsOfGrants([{ scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID }, sees]);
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
      { scope: unit, roleId: BuiltInRoles.OWNER_ROLE_ID },
      { scope: unit, permission: "projects.manage" },
      // Below its reach it still gives reading the members there.
      { scope: ORG, permission: "node.access" },
      // Does nothing at all there, yet shows the server.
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
    // The owner may have lost any of it since: the node takes nothing for a grant it has already.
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
    // Taking away part of a grant ends it: what is left of it is granted anew.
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
    // Unticking the floor itself takes the place away.
    expect(grantsOfDrafts([withPermissions(show(back), new Set())])).toEqual([]);
  });
});

describe("where a new token starts read-only", () => {
  const places = placesOf(
    [
      { id: "org_a", name: "acme" },
      { id: "org_b", name: "beta" },
    ],
    (org) =>
      org === "org_a" ? [{ id: "prj_games", name: "games" }] : [{ id: "prj_web", name: "web" }],
    (project) => (project === "prj_web" ? [{ id: "unt_site", name: "site" }] : []),
    true,
  );
  const start = (held: ReadonlyArray<string>, org: string | null = "org_a", settled = true) =>
    startDrafts(
      places,
      org,
      (scope) => held.includes(scope),
      () => settled,
    )?.map((draft) => [draft.scope, draft.role]);
  const VIEWER = BuiltInRoles.VIEWER_ROLE_ID;

  it("starts on the widest places held, in the organisation it opens in first", () => {
    expect(start(["org:org_a", "project:prj_games", "org:org_b"])).toEqual([["org:org_a", VIEWER]]);
    expect(start(["project:prj_games", "unit:unt_site"])).toEqual([["project:prj_games", VIEWER]]);
    // Nothing held where it opens: wherever else the person is.
    expect(start(["unit:unt_site"])).toEqual([["unit:unt_site", VIEWER]]);
    expect(start(["org:org_a", "org:org_b"], null)).toEqual([
      ["org:org_a", VIEWER],
      ["org:org_b", VIEWER],
    ]);
  });

  it("starts on the node only when nothing inside it is held, and empty when nothing is", () => {
    expect(start(["node"])).toEqual([["node", BuiltInRoles.NODE_VIEWER_ROLE_ID]]);
    expect(start([])).toEqual([]);
  });

  it("waits for the node's answer, and for what a place it may not read holds", () => {
    expect(
      startDrafts(
        places,
        "org_a",
        () => undefined,
        () => true,
      ),
    ).toBeUndefined();
    expect(start(["project:prj_games"], "org_a", false)).toBeUndefined();
    // A place it may read is not looked into: its servers need not have loaded.
    expect(start(["org:org_a"], "org_a", false)).toEqual([["org:org_a", VIEWER]]);
  });
});
