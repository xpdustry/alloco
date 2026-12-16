import { BuiltInRoles } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { placesOf, type TokenGrant } from "./grants.ts";
import {
  draftsOfGrants,
  grantsOfDrafts,
  shownOf,
  startDrafts,
  withScopeLevel,
} from "./tokenDraft.ts";

const ORG = "org:org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const OTHER = "org:org_01kbx6z1yq8wqz3y3m2v9n4t5b";
const UNKNOWN = "rol_01kbx6z1yq8wqz3y3m2v9n4t5r";

const NONE = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
} as const;

const levelsOfRole = (_scope: string, role: string) =>
  BuiltInRoles.ALL_ROLES.find((each) => each.id === role)?.levels;

describe("token drafts", () => {
  it("gives back exactly the grants it was made from, even a level its role already gives", () => {
    const grants: ReadonlyArray<TokenGrant> = [
      { scope: ORG, roleId: BuiltInRoles.OPERATOR_ROLE_ID },
      { scope: ORG, category: "config", level: "read" },
      { scope: ORG, category: "network", level: "write" },
      { scope: "node", roleId: BuiltInRoles.NODE_VIEWER_ROLE_ID },
    ];
    const drafts = draftsOfGrants(grants);
    expect(grantsOfDrafts(drafts)).toEqual(grants);
    const [first] = drafts;
    if (first === undefined) throw new Error("no draft");
    expect(shownOf(first, levelsOfRole).levels).toMatchObject({
      data: "write",
      config: "read",
      network: "write",
    });
  });

  it("keeps a role it cannot read as its scope's role, and the last of two roles on one scope", () => {
    const unknown = { scope: OTHER, roleId: UNKNOWN };
    const beside = { scope: OTHER, category: "data", level: "read" } as const;
    const drafts = draftsOfGrants([
      { scope: ORG, roleId: BuiltInRoles.OPERATOR_ROLE_ID },
      unknown,
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      beside,
    ]);
    // The node keeps one role per place, the later one.
    expect(grantsOfDrafts(drafts)).toEqual([
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      unknown,
      beside,
    ]);
    const [, other] = drafts;
    if (other === undefined) throw new Error("no draft");
    expect(shownOf(other, levelsOfRole)).toMatchObject({ role: UNKNOWN, roleLevels: undefined });
  });

  it("raises a level beside the role, and sets the scope by hand below it", () => {
    const [draft] = draftsOfGrants([{ scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID }]);
    if (draft === undefined) throw new Error("no draft");
    const show = (each: typeof draft) => shownOf(each, levelsOfRole);
    const raised = withScopeLevel(show(draft), "data", "write");
    expect(grantsOfDrafts([raised])).toEqual([
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
      { scope: ORG, category: "data", level: "write" },
    ]);
    expect(grantsOfDrafts([withScopeLevel(show(raised), "data", "read")])).toEqual([
      { scope: ORG, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    ]);
    const lowered = withScopeLevel(show(raised), "console", "none");
    expect(lowered.role).toBeNull();
    expect(grantsOfDrafts([lowered])).toEqual([
      { scope: ORG, category: "access", level: "read" },
      { scope: ORG, category: "config", level: "read" },
      { scope: ORG, category: "power", level: "read" },
      { scope: ORG, category: "data", level: "write" },
      { scope: ORG, category: "network", level: "read" },
    ]);
  });

  it("shows what a role gives now, not what it gave when the form opened", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const drafts = draftsOfGrants([custom]);
    const [draft] = drafts;
    if (draft === undefined) throw new Error("no draft");
    const now = { ...NONE, config: "write", power: "write" } as const;
    expect(shownOf(draft, () => now).levels).toMatchObject({ config: "write", power: "write" });
    expect(grantsOfDrafts(drafts)).toEqual([custom]);
  });

  it("keeps a role that stops being listed, and holds levels set there beside it", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const [draft] = draftsOfGrants([custom]);
    if (draft === undefined) throw new Error("no draft");
    const gone = shownOf(draft, () => undefined);
    expect(gone.roleLevels).toBeUndefined();
    expect(grantsOfDrafts([withScopeLevel(gone, "data", "read")])).toEqual([
      custom,
      { scope: ORG, category: "data", level: "read" },
    ]);
  });

  it("counts every level held beside a role as extra, even one the role gives now", () => {
    const [draft] = draftsOfGrants([
      { scope: ORG, roleId: BuiltInRoles.OPERATOR_ROLE_ID },
      { scope: ORG, category: "config", level: "read" },
      { scope: ORG, category: "network", level: "write" },
    ]);
    if (draft === undefined) throw new Error("no draft");
    expect(shownOf(draft, levelsOfRole).extras).toEqual(["config", "network"]);
  });

  it("drops the Node category a role gives anywhere but the node", () => {
    const custom = { scope: ORG, roleId: UNKNOWN };
    const [draft] = draftsOfGrants([custom]);
    if (draft === undefined) throw new Error("no draft");
    const shown = shownOf(draft, () => ({ ...NONE, node: "read", data: "read" }));
    expect(shown.levels).toMatchObject({ node: "none", data: "read" });
    expect(shown.roleLevels?.node).toBe("none");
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
