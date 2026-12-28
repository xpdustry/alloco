import {
  Access,
  BuiltInRoles,
  Ids,
  Permissions,
  PermissionScopes,
  TokenExtension,
} from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { isPermissionGrant, placesOf, type TokenGrant } from "../access/grantScopes.ts";
import {
  type Change,
  changesOf,
  type Choice,
  grantsAfter,
  groundOf,
  placeOf,
  repicked,
  type Row,
  rowsOf,
  slotOf,
  UNTOUCHED,
} from "./tokenExtensionRows.ts";

const ORG = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5c");
const PROJECT = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t5f");
const UNIT = Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5d");
const TOKEN = Ids.TokenId.make("tok_01kbx6z1yq8wqz3y3m2v9n4t5e");

const additions = (...add: ReadonlyArray<string>) => {
  const query = new URLSearchParams(add.map((each) => ["add", each]));
  const extension = TokenExtension.parse(`/account/tokens/${TOKEN}`, `?${query.toString()}`);
  if (extension === undefined) throw new Error("The link does not parse.");
  return extension.add;
};
const permissionsOfRole = (_scope: string, role: string) => {
  const found = BuiltInRoles.ALL_ROLES.find((each) => each.id === role);
  return found === undefined ? undefined : new Set(found.permissions);
};

const OPERATOR: TokenGrant = { scope: Access.orgScope(ORG), roleId: Access.OPERATOR_ROLE_ID };
const PLACES = placesOf(
  [{ id: ORG, name: "xpdustry" }],
  () => [{ id: PROJECT, name: "games" }],
  () => [{ id: UNIT, name: "lobby" }],
  true,
);

const groundWith = (grants: ReadonlyArray<TokenGrant>, places = PLACES) =>
  groundOf(grants, permissionsOfRole, (scope) => placeOf(places, scope));

const statesOf = (grants: ReadonlyArray<TokenGrant>, ...add: ReadonlyArray<string>) =>
  changesOf(groundWith(grants), additions(...add)).map((change) => [
    slotOf(change.addition),
    change.state,
  ]);

describe("placeOf", () => {
  it("places a listed server in its project and organisation", () => {
    expect(placeOf(PLACES, `unit:${UNIT}`)).toEqual({
      kind: "unit",
      org: ORG,
      project: PROJECT,
      unit: UNIT,
    });
    expect(placeOf(PLACES, `project:${PROJECT}`)).toEqual({
      kind: "project",
      org: ORG,
      project: PROJECT,
    });
    expect(placeOf(PLACES, `org:${ORG}`)).toEqual({ kind: "org", org: ORG });
    expect(placeOf(PLACES, "node")).toEqual({ kind: "node" });
  });

  it("sets a place it cannot list alone under the node", () => {
    const gone = Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5z");
    const server = placeOf(PLACES, `unit:${gone}`);
    expect(PermissionScopes.covers({ kind: "node" }, server)).toBe(true);
    expect(PermissionScopes.covers(server, server)).toBe(true);
    for (const place of PLACES) {
      if (place.kind !== "node")
        expect(PermissionScopes.touches(placeOf(PLACES, place.scope), server)).toBe(false);
    }
    expect(placeOf([], `org:${ORG}`)).toEqual({ kind: "org", org: ORG });
  });
});

describe("changesOf", () => {
  it("adds what the token lacks, and what each asked one includes on its place", () => {
    const changes = changesOf(groundWith([]), additions(`settings.write:${UNIT}`, "node.read"));
    expect(
      changes.map((change) => [change.addition.permission, change.state, change.with]),
    ).toEqual([
      ["settings.write", "new", []],
      ["node.read", "new", []],
      ["settings.read", "new", ["settings.write"]],
    ]);
  });

  it("holds what a granted permission includes, or a role gives, there or above", () => {
    expect(statesOf([{ scope: "node", permission: "node.settings" }], "node.read")).toEqual([
      ["node.read@node", "held"],
    ]);
    const viewer: TokenGrant = { scope: Access.orgScope(ORG), roleId: Access.VIEWER_ROLE_ID };
    expect(statesOf([viewer], `files.read:${UNIT}`, `settings.write:${ORG}`)).toEqual([
      [`files.read@unit:${UNIT}`, "held"],
      [`settings.write@org:${ORG}`, "new"],
    ]);
    expect(
      statesOf(
        [{ scope: Access.unitScope(UNIT), permission: "files.write" }],
        `files.read:${PROJECT}`,
      ),
    ).toEqual([[`files.read@project:${PROJECT}`, "new"]]);
  });

  it("holds a floor under anything held there or above, not for seeing the place from inside", () => {
    const onServer: TokenGrant = { scope: Access.unitScope(UNIT), permission: "console.read" };
    expect(
      statesOf([onServer], `status.read:${ORG}`, `status.read:${PROJECT}`, `status.read:${UNIT}`),
    ).toEqual([
      [`status.read@org:${ORG}`, "new"],
      [`status.read@project:${PROJECT}`, "new"],
      [`status.read@unit:${UNIT}`, "held"],
    ]);
    const onOrg: TokenGrant = { scope: Access.orgScope(ORG), permission: "console.read" };
    expect(statesOf([onOrg], `status.read:${PROJECT}`)).toEqual([
      [`status.read@project:${PROJECT}`, "held"],
    ]);
    expect(statesOf([onServer], "status.read")).toEqual([["status.read@node", "new"]]);
  });

  it("says a role it cannot read may hold it, never that it does not", () => {
    const custom: TokenGrant = {
      scope: Access.orgScope(ORG),
      roleId: Ids.RoleId.make("rol_01kbx6z1yq8wqz3y3m2v9n4t5r"),
    };
    expect(statesOf([custom], `settings.read:${ORG}`, `status.read:${UNIT}`)).toEqual([
      [`settings.read@org:${ORG}`, "unknown"],
      [`status.read@unit:${UNIT}`, "held"],
    ]);
    const files: TokenGrant = { scope: Access.orgScope(ORG), permission: "files.write" };
    expect(statesOf([custom, files], `files.read:${ORG}`)).toEqual([
      [`files.read@org:${ORG}`, "held"],
    ]);
  });
});

describe("rowsOf and repicked", () => {
  const ground = groundWith([]);
  const open = (...add: ReadonlyArray<string>) => {
    const changes = changesOf(ground, additions(...add));
    let choice: Choice = UNTOUCHED;
    const rows = () => rowsOf(ground, changes, () => "add", choice.unpicked);
    const row = (slot: string) => {
      const found = rows().find((each) => slotOf(each.change.addition) === slot);
      if (found?.kind !== "add") throw new Error(`no ${slot}`);
      return found;
    };
    const click = (slot: string) => {
      const { change, picked } = row(slot);
      choice = repicked(ground, rows(), choice, change, !picked);
    };
    return { row, click, rows };
  };

  it("unticks what needs the one unticked on its place, and ticks what one includes", () => {
    const elsewhere = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5b");
    const page = open(`console.read:${UNIT}`, `console.send:${UNIT}`, `console.read:${elsewhere}`);
    expect(page.row(`console.read@unit:${UNIT}`).by).toBeNull();
    page.click(`console.read@unit:${UNIT}`);
    expect(page.row(`console.send@unit:${UNIT}`).picked).toBe(false);
    expect(page.row(`console.read@org:${elsewhere}`).picked).toBe(true);
    page.click(`console.send@unit:${UNIT}`);
    expect(page.row(`console.read@unit:${UNIT}`).picked).toBe(true);
  });

  it("unticks with an asked one what came only with it, until one is ticked back on its own", () => {
    const page = open(`console.exec:${UNIT}`, `files.read:${PROJECT}`);
    const ticked = () =>
      page
        .rows()
        .flatMap((row) => (row.kind === "add" && row.picked ? [slotOf(row.change.addition)] : []));
    const exec = `console.exec@unit:${UNIT}`;
    const send = `console.send@unit:${UNIT}`;
    expect(page.row(send).with).toEqual(["console.exec"]);
    page.click(exec);
    expect(ticked()).toEqual([`files.read@project:${PROJECT}`, `files.read@unit:${UNIT}`]);
    page.click(send);
    expect(ticked()).toEqual([
      `files.read@project:${PROJECT}`,
      send,
      `console.read@unit:${UNIT}`,
      `files.read@unit:${UNIT}`,
    ]);
    expect(page.row(send)).toMatchObject({ sent: true, with: [] });
    page.click(exec);
    expect(ticked()).toHaveLength(page.rows().length);
    expect(page.row(send).with).toEqual(["console.exec"]);
  });

  it("keeps a row ticked back by hand while others are unticked, until something it needs is", () => {
    const page = open(`console.exec:${UNIT}`, `power.control:${UNIT}`, `power.update:${UNIT}`);
    const ticked = () =>
      page
        .rows()
        .flatMap((row) =>
          row.kind === "add" && row.picked ? [row.change.addition.permission] : [],
        )
        .toSorted();
    page.click(`console.exec@unit:${UNIT}`);
    page.click(`console.send@unit:${UNIT}`);
    page.click(`power.update@unit:${UNIT}`);
    expect(ticked()).toEqual(["console.read", "console.send", "power.control"]);
    page.click(`console.exec@unit:${UNIT}`);
    page.click(`console.exec@unit:${UNIT}`);
    expect(ticked()).toEqual(["console.read", "console.send", "power.control"]);
    page.click(`console.read@unit:${UNIT}`);
    expect(ticked()).toEqual(["power.control"]);
  });

  it("leaves a row ticked whose asker is still being checked", () => {
    const changes = changesOf(ground, additions(`files.write:${UNIT}`, `power.control:${UNIT}`));
    const kindOf = (change: Change) =>
      change.addition.permission === "files.write" ? "checking" : "add";
    const rows = rowsOf(ground, changes, kindOf, UNTOUCHED.unpicked);
    const power = rows.find((row) => row.change.addition.permission === "power.control");
    if (power === undefined) throw new Error("no power row");
    const { unpicked } = repicked(ground, rows, UNTOUCHED, power.change, false);
    expect([...unpicked]).toEqual([`power.control@unit:${UNIT}`]);
  });

  it("grants alone a sent row that carries the others sent on its place", () => {
    const scope = `unit:${UNIT}`;
    const page = open(`console.exec:${UNIT}`, `status.read:${UNIT}`, `files.read:${PROJECT}`);
    expect(page.rows().every((row) => row.kind === "add" && row.sent)).toBe(true);
    expect(grantsAfter([], page.rows())).toEqual([
      { scope, permission: "console.exec" },
      { scope: Access.projectScope(PROJECT), permission: "files.read" },
    ]);
  });

  it("leaves free a floor asked on a place around another ask: it shows more than that one", () => {
    const page = open(`status.read:${ORG}`, `files.read:${UNIT}`);
    expect(page.row(`status.read@org:${ORG}`).picked).toBe(true);
    expect(page.row(`status.read@org:${ORG}`).by).toBeNull();
    page.click(`status.read@org:${ORG}`);
    expect(page.row(`status.read@org:${ORG}`).picked).toBe(false);
    expect(grantsAfter([], page.rows())).toEqual([
      { scope: Access.unitScope(UNIT), permission: "files.read" },
    ]);
  });

  it("keeps the outermost of floors free, and locks one inside it only while it is ticked", () => {
    const page = open(`status.read:${UNIT}`, `status.read:${ORG}`);
    expect(page.row(`status.read@org:${ORG}`).by).toBeNull();
    expect(page.row(`status.read@unit:${UNIT}`).by?.from).toBe("above");
    page.click(`status.read@org:${ORG}`);
    expect(
      page
        .rows()
        .flatMap((row) => (row.kind === "add" && row.picked ? [slotOf(row.change.addition)] : [])),
    ).toEqual([`status.read@unit:${UNIT}`]);
    expect(page.row(`status.read@unit:${UNIT}`).by).toBeNull();
  });

  it("names the nearest row that brings one", () => {
    const page = open(`files.write:${ORG}`, `files.read:${PROJECT}`, `files.read:${UNIT}`);
    expect(page.row(`files.read@unit:${UNIT}`).by?.change.addition.scope).toBe(
      `project:${PROJECT}`,
    );
  });

  it("sends each row picked, beside the grants the token has", () => {
    const changes = changesOf(ground, additions(`files.read:${ORG}`, `files.read:${UNIT}`));
    const rows = rowsOf(ground, changes, () => "add", new Set([`files.read@unit:${UNIT}`]));
    expect(rows.map((row) => row.kind === "add" && row.picked)).toEqual([true, true]);
    expect(grantsAfter([OPERATOR], rows)).toEqual([
      OPERATOR,
      { scope: Access.orgScope(ORG), permission: "files.read" },
    ]);
  });
});

describe("rowsOf over generated links", () => {
  const A = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5a");
  const B = Ids.OrgId.make("org_01kbx6z1yq8wqz3y3m2v9n4t5b");
  const P = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t5p");
  const Q = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t5q");
  const R = Ids.ProjectId.make("prj_01kbx6z1yq8wqz3y3m2v9n4t5r");
  const UNITS: Readonly<Record<string, ReadonlyArray<Ids.UnitId>>> = {
    [P]: [
      Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5p"),
      Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5v"),
    ],
    [Q]: [Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5w")],
    [R]: [Ids.UnitId.make("unt_01kbx6z1yq8wqz3y3m2v9n4t5x")],
  };
  const PROJECTS: Readonly<Record<string, ReadonlyArray<Ids.ProjectId>>> = {
    [A]: [P, Q],
    [B]: [R],
  };
  const places = placesOf(
    [
      { id: A, name: "a" },
      { id: B, name: "b" },
    ],
    (org) => (PROJECTS[org] ?? []).map((id) => ({ id, name: id })),
    (project) => (UNITS[project] ?? []).map((id) => ({ id, name: id })),
    true,
  );
  const truth = new Map<string, PermissionScopes.Place>([
    ["node", { kind: "node" }],
    ...Object.entries(PROJECTS).flatMap(([org, projects]) => [
      [`org:${org}`, { kind: "org", org }] as const,
      ...projects.flatMap((project) => [
        [`project:${project}`, { kind: "project", org, project }] as const,
        ...(UNITS[project] ?? []).map(
          (unit) => [`unit:${unit}`, { kind: "unit", org, project, unit }] as const,
        ),
      ]),
    ]),
  ]);
  const scopes = [...truth.keys()].filter(TokenExtension.isScope);
  const at = (scope: string) => {
    const found = truth.get(scope);
    if (found === undefined) throw new Error(`no ${scope}`);
    return found;
  };

  const givenOnAll = (
    grants: ReadonlyArray<PermissionScopes.Grant>,
    permission: Permissions.PermissionId,
    target: PermissionScopes.Place,
  ) =>
    Permissions.permissionOf(permission).floor
      ? grants.some((grant) => PermissionScopes.covers(grant.place, target))
      : PermissionScopes.holds(grants, permission, target);
  const asNode = (grants: ReadonlyArray<TokenGrant>): ReadonlyArray<PermissionScopes.Grant> =>
    grants.map((grant) => ({
      place: at(grant.scope),
      permissions: Permissions.closed(
        isPermissionGrant(grant)
          ? [grant.permission]
          : (BuiltInRoles.ALL_ROLES.find((role) => role.id === grant.roleId)?.permissions ?? []),
      ),
    }));
  const generator = (seed: number) => {
    let state = seed;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pick = <T>(list: ReadonlyArray<T>): T => {
      const found = list[Math.floor(next() * list.length)];
      if (found === undefined) throw new Error("nothing to pick");
      return found;
    };
    const addition = (): TokenExtension.Addition => {
      const permission = next() < 0.4 ? pick(Permissions.FLOOR) : pick(Permissions.PERMISSION_IDS);
      const scope = pick(
        scopes.filter((each) => PermissionScopes.reaches(permission, at(each).kind)),
      );
      return { permission, scope };
    };
    const grant = (): TokenGrant => {
      if (next() < 0.5) return addition();
      const scope = pick(scopes);
      const roles = scope === "node" ? BuiltInRoles.NODE_ROLES : BuiltInRoles.TENANT_ROLES;
      return { scope, roleId: Ids.RoleId.make(pick(roles).id) };
    };
    const some = <T>(most: number, each: () => T) =>
      Array.from({ length: Math.floor(next() * (most + 1)) }, each);
    return { next, pick, addition, grant, some };
  };

  type Offered = Extract<Row, { readonly kind: "add" }>;
  const isFloor = (row: Row) => Permissions.permissionOf(row.change.addition.permission).floor;
  const shown = (row: Row) => row.kind === "held" || (row.kind === "add" && row.picked);
  const REACH = {
    "a floor brought from above": (row: Offered) => isFloor(row) && row.by?.from === "above",
    "a floor brought on its own place": (row: Offered) => isFloor(row) && row.by?.from === "here",
    "a permission brought from above": (row: Offered) => !isFloor(row) && row.by?.from === "above",
  };
  const heldThroughRole = (rows: ReadonlyArray<Row>, grants: ReadonlyArray<TokenGrant>) => {
    const alone = asNode(grants.filter(isPermissionGrant));
    return rows.some(
      (row) =>
        row.kind === "held" &&
        !PermissionScopes.holds(
          alone,
          row.change.addition.permission,
          at(row.change.addition.scope),
        ),
    );
  };
  const refusedWith = (rows: ReadonlyArray<Row>): ReadonlyArray<Offered> => {
    const sent = new Set(
      rows.flatMap((row) => (row.kind === "add" && row.sent ? [slotOf(row.change.addition)] : [])),
    );
    return rows.flatMap((row) =>
      row.kind === "add" &&
      row.change.with.length > 0 &&
      row.change.with.every(
        (permission) => !sent.has(slotOf({ permission, scope: row.change.addition.scope })),
      )
        ? [row]
        : [],
    );
  };
  const reachedBy = (rows: ReadonlyArray<Row>, grants: ReadonlyArray<TokenGrant>) => {
    const offered = rows.flatMap((row) => (row.kind === "add" ? [row] : []));
    return [
      ...Object.entries(REACH).flatMap(([what, reaches]) => (offered.some(reaches) ? [what] : [])),
      ...(rows.some((row) => row.kind === "held") ? ["a row already held"] : []),
      ...(heldThroughRole(rows, grants) ? ["a row held through a role"] : []),
      ...(refusedWith(rows).length > 0 ? ["a row refused with what brought it"] : []),
    ];
  };

  const chosenAfter = (
    chosen: ReadonlySet<string>,
    row: Offered,
    unpicked: ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const { permission, scope } = row.change.addition;
    const ticked = row.picked
      ? []
      : [permission, ...Permissions.closed([permission])].map((each) =>
          slotOf({ permission: each, scope }),
        );
    return new Set([...chosen, ...ticked].filter((slot) => !unpicked.has(slot)));
  };

  it("shows ticked exactly what the node says the token holds once the sent rows are approved", () => {
    const reached = new Map<string, number>();
    const count = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
    let cases = 0;
    for (let seed = 1; seed <= 600; seed += 1) {
      const { next, pick, addition, grant, some } = generator(seed);
      const grants: ReadonlyArray<TokenGrant> = some(2, grant);
      const asked = [...new Map(some(7, addition).map((each) => [slotOf(each), each])).values()];
      const refused = new Set(
        Permissions.PERMISSION_IDS.filter(
          (id) => !Permissions.permissionOf(id).floor && next() < 0.1,
        ),
      );
      const above = (id: Permissions.PermissionId) =>
        [...Permissions.closed([id])].some((each) => refused.has(each));
      const ground = groundOf(grants, permissionsOfRole, (scope) => placeOf(places, scope));
      const changes = changesOf(ground, asked);
      const kindOf = (change: Change) =>
        change.state === "held" ? "held" : above(change.addition.permission) ? "above" : "add";
      let choice: Choice = UNTOUCHED;
      let clicked: { readonly slot: string; readonly was: boolean } | null = null;
      let chosen: ReadonlySet<string> = new Set();
      let byHand: ReadonlyArray<TokenExtension.Addition> = [];
      for (let click = 0; click <= 8; click += 1) {
        cases += 1;
        const rows = rowsOf(ground, changes, kindOf, choice.unpicked);
        const sent = asNode(grantsAfter(grants, rows));
        const smuggled = refusedWith(rows)
          .filter((row) => row.sent)
          .map((row) => slotOf(row.change.addition))
          .filter((slot) => !chosen.has(slot));
        expect({ seed, click, smuggled }).toEqual({ seed, click, smuggled: [] });
        const isSent = (addition: TokenExtension.Addition) =>
          rows.some(
            (row) =>
              row.kind === "add" && row.sent && slotOf(row.change.addition) === slotOf(addition),
          );
        const lost = byHand.filter((each) => !isSent(each)).map(slotOf);
        expect({ seed, click, lost }).toEqual({ seed, click, lost: [] });
        if (
          clicked?.was === true &&
          refusedWith(rows).some((row) =>
            byHand.some((each) => slotOf(each) === slotOf(row.change.addition)),
          )
        ) {
          count("a row ticked by hand kept as another is unticked");
        }
        const wrong = rows.flatMap((row) => {
          const { permission, scope } = row.change.addition;
          return shown(row) === givenOnAll(sent, permission, at(scope))
            ? []
            : [slotOf(row.change.addition)];
        });
        expect({ seed, click, wrong }).toEqual({ seed, click, wrong: [] });
        const again = rows.find((row) => slotOf(row.change.addition) === clicked?.slot);
        expect({
          seed,
          click,
          flipped: again === undefined || shown(again) !== clicked?.was,
        }).toEqual({
          seed,
          click,
          flipped: true,
        });
        const offered = rows.flatMap((row) => (row.kind === "add" ? [row] : []));
        for (const what of reachedBy(rows, grants)) count(what);
        const ticked = offered.filter((row) => row.picked);
        expect({
          seed,
          click,
          stuck: ticked.length > 0 && ticked.every((row) => row.by !== null),
        }).toEqual({
          seed,
          click,
          stuck: false,
        });
        const free = offered.filter((row) => row.by === null);
        if (free.length === 0) break;
        const row = pick(free);
        clicked = { slot: slotOf(row.change.addition), was: row.picked };
        choice = repicked(ground, rows, choice, row.change, !row.picked);
        chosen = chosenAfter(chosen, row, choice.unpicked);
        const { permission, scope } = row.change.addition;
        byHand = row.picked
          ? byHand.filter(
              (each) =>
                each.scope !== scope ||
                (each.permission !== permission &&
                  !Permissions.closed([each.permission]).has(permission)),
            )
          : [...byHand, ...(isFloor(row) ? [] : [row.change.addition])];
      }
    }
    expect([...reached.keys()].toSorted()).toEqual(
      [
        ...Object.keys(REACH),
        "a row already held",
        "a row held through a role",
        "a row refused with what brought it",
        "a row ticked by hand kept as another is unticked",
      ].toSorted(),
    );
    expect(cases).toBeGreaterThan(3000);
  });
});
