import { BuiltInRoles, Permissions, TokenExtension } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { broughtBy, type Change, planExtension, repicked, rowsOf, slotOf } from "./extension.ts";
import { coveringOf, isPermissionGrant, placesOf, type TokenGrant } from "./grants.ts";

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

describe("broughtBy", () => {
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
    expect(broughtBy(changes, status, covering)).toBeNull();
    expect(broughtBy(changes, addresses, covering)).not.toBeNull();
    expect(broughtBy([addresses], status, covering)).not.toBeNull();
    expect(broughtBy([addresses], addresses, covering)).toBeNull();
    expect([...repicked(changes, new Set(), status, false)]).toEqual([
      slotOf(status.addition),
      slotOf(addresses.addition),
    ]);
  });

  it("locks a server's floor while anything on a place holding it is ticked", () => {
    const changes = changesOf(`files.read:${ORG}`, `power.read:${UNIT}`);
    const files = find(changes, `files.read@org:${ORG}`);
    const status = find(changes, `power.read@unit:${UNIT}`);
    expect(broughtBy([files, status], status, covering)).not.toBeNull();
    expect(broughtBy([status], status, covering)).toBeNull();
    // A floor on the organisation sees it too, and so every server in it.
    const floors = changesOf(`network.read:${ORG}`, `power.read:${UNIT}`);
    expect(broughtBy(floors, find(floors, `power.read@unit:${UNIT}`), covering)).not.toBeNull();
  });

  it("locks by its own place alone where it cannot tell what holds it", () => {
    const changes = changesOf(`files.read:${ORG}`, `power.read:${UNIT}`);
    const status = find(changes, `power.read@unit:${UNIT}`);
    expect(broughtBy(changes, status, (scope) => ["node", scope])).toBeNull();
  });
});

describe("broughtBy across places", () => {
  const PROJECT = "prj_01kbx6z1yq8wqz3y3m2v9n4t5f";
  const covering = (scope: string) =>
    scope === `unit:${UNIT}` ? ["node", `org:${ORG}`, `project:${PROJECT}`, scope] : [scope];
  const changesOf = (...add: ReadonlyArray<string>) =>
    planExtension([], additions(...add), permissionsOfRole, covering).changes;

  it("names the row on a holding place that grants the same permission, or one including it", () => {
    const [onOrg, onServer] = changesOf(`files.write:${ORG}`, `files.read:${UNIT}`);
    if (onOrg === undefined || onServer === undefined) throw new Error("no changes");
    expect(broughtBy([onOrg, onServer], onServer, covering)).toBe(onOrg);
    expect(broughtBy([onServer], onOrg, covering)).toBeNull();
  });

  it("leaves what one includes on its own place free, for unticking it to untick both", () => {
    const changes = changesOf(`files.write:${UNIT}`, `files.read:${UNIT}`);
    const read = changes.find((change) => change.addition.permission === "files.read");
    if (read === undefined) throw new Error("no files.read");
    expect(broughtBy(changes, read, covering)).toBeNull();
  });
});

describe("rowsOf over generated links", () => {
  const A = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
  const B = "org_01kbx6z1yq8wqz3y3m2v9n4t5b";
  const P = "prj_01kbx6z1yq8wqz3y3m2v9n4t5p";
  const places = placesOf(
    [
      { id: A, name: "a" },
      { id: B, name: "b" },
    ],
    (org) => (org === A ? [{ id: P, name: "p" }] : []),
    () => [
      { id: "unt_01kbx6z1yq8wqz3y3m2v9n4t5u", name: "u" },
      { id: "unt_01kbx6z1yq8wqz3y3m2v9n4t5v", name: "v" },
    ],
    true,
  );
  const covering = (scope: string) => coveringOf(places, scope);
  const scopes = places.map((place) => place.scope).filter(TokenExtension.isScope);

  /** What a token with `grants` may do on `addition`'s place, by the rule the node decides with. */
  const holds = (grants: ReadonlyArray<TokenGrant>, addition: TokenExtension.Addition) =>
    grants.some(
      (grant) =>
        isPermissionGrant(grant) &&
        covering(addition.scope).includes(grant.scope) &&
        (Permissions.permissionOf(addition.permission).floor ||
          Permissions.closed([grant.permission]).has(addition.permission)),
    );

  /** A small seeded generator: a failing seed reruns the same link. */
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
      const permission = pick(Permissions.PERMISSION_IDS);
      return { permission, scope: Permissions.NODE_ONLY.has(permission) ? "node" : pick(scopes) };
    };
    const some = <T>(most: number, each: () => T) =>
      Array.from({ length: Math.floor(next() * (most + 1)) }, each);
    return { next, pick, addition, some };
  };

  it("shows ticked exactly what the token holds once the ticked rows are sent", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const { next, pick, addition, some } = generator(seed);
      const grants: ReadonlyArray<TokenGrant> = some(2, addition);
      const asked = [...new Map(some(6, addition).map((each) => [slotOf(each), each])).values()];
      // What the owner may not give: a permission is refused with all that include it.
      const refused = new Set(
        Permissions.PERMISSION_IDS.filter(
          (id) => !Permissions.permissionOf(id).floor && next() < 0.1,
        ),
      );
      const above = (id: Permissions.PermissionId) =>
        [...Permissions.closed([id])].some((each) => refused.has(each));
      const plan = planExtension(grants, asked, permissionsOfRole, covering);
      let unpicked: ReadonlySet<string> = new Set();
      for (let click = 0; click <= 6; click += 1) {
        const rows = rowsOf(
          plan.changes,
          (change) =>
            change.state === "held" ? "held" : above(change.addition.permission) ? "above" : "add",
          unpicked,
          covering,
        );
        const sent = planExtension(
          grants,
          rows.flatMap((row) => (row.kind === "add" && row.picked ? [row.change.addition] : [])),
          permissionsOfRole,
          covering,
        ).grants;
        const wrong = rows.flatMap((row) => {
          const ticked = row.kind === "held" || (row.kind === "add" && row.picked);
          return ticked === holds(sent, row.change.addition) ? [] : [slotOf(row.change.addition)];
        });
        expect({ seed, click, wrong }).toEqual({ seed, click, wrong: [] });
        const free = rows.flatMap((row) => (row.kind === "add" && row.by === null ? [row] : []));
        if (free.length === 0) break;
        const row = pick(free);
        unpicked = repicked(plan.changes, unpicked, row.change, !row.picked);
      }
    }
  });
});
