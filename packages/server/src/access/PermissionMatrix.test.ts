import { Access, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as PermissionMatrix from "./PermissionMatrix.ts";

const suffix = (index: number) => `${Str.repeat(25)("0")}${index}`;

const orgA = Ids.OrgId.make(`org_${suffix(1)}`);
const orgB = Ids.OrgId.make(`org_${suffix(2)}`);
const games = Ids.ProjectId.make(`prj_${suffix(1)}`);
const web = Ids.ProjectId.make(`prj_${suffix(2)}`);
const paper = Ids.UnitId.make(`unt_${suffix(1)}`);
const lobby = Ids.UnitId.make(`unt_${suffix(2)}`);
const site = Ids.UnitId.make(`unt_${suffix(3)}`);
const far = Ids.UnitId.make(`unt_${suffix(4)}`);
const elsewhere = Ids.ProjectId.make(`prj_${suffix(3)}`);

const { NODE } = PermissionMatrix;
const inA: PermissionMatrix.Place = { kind: "org", org: orgA };
const inB: PermissionMatrix.Place = { kind: "org", org: orgB };
const inGames: PermissionMatrix.Place = { kind: "project", org: orgA, project: games };
const inWeb: PermissionMatrix.Place = { kind: "project", org: orgA, project: web };
const onPaper: PermissionMatrix.Place = { kind: "unit", org: orgA, project: games, unit: paper };
const onLobby: PermissionMatrix.Place = { kind: "unit", org: orgA, project: games, unit: lobby };
const onSite: PermissionMatrix.Place = { kind: "unit", org: orgA, project: web, unit: site };
const onFar: PermissionMatrix.Place = { kind: "unit", org: orgB, project: elsewhere, unit: far };

const levelsOf = (id: Ids.RoleId): Access.Levels => {
  const found = Arr.findFirst(Access.BUILT_IN_ROLES, (role) => role.id === id);
  assert.isTrue(found._tag === "Some", id);
  return found._tag === "Some" ? found.value.levels : PermissionMatrix.NO_LEVELS;
};

const OWNER = levelsOf(Access.OWNER_ROLE_ID);
const HOST = levelsOf(Access.HOST_ROLE_ID);
const OPERATOR = levelsOf(Access.OPERATOR_ROLE_ID);
const VIEWER = levelsOf(Access.VIEWER_ROLE_ID);
const NODE_ADMIN = levelsOf(Access.NODE_ADMIN_ROLE_ID);
const NODE_OPERATOR = levelsOf(Access.NODE_OPERATOR_ROLE_ID);
const NODE_VIEWER = levelsOf(Access.NODE_VIEWER_ROLE_ID);

/** One category at one level, as a token's level grant is loaded. */
const only = (category: Access.Category, level: Access.Level): Access.Levels =>
  PermissionMatrix.clampLevels({ ...PermissionMatrix.NO_LEVELS, [category]: level });

const holding = (
  ...grants: ReadonlyArray<readonly [PermissionMatrix.Place, Access.Levels]>
): PermissionMatrix.Holder => ({
  grants: Arr.map(grants, ([place, levels]): PermissionMatrix.Grant => ({ place, levels })),
});

const ADMIN = holding([NODE, NODE_ADMIN]);
/** Manages the node's people and nothing else. */
const PEOPLE = holding([NODE, only("access", "full")]);

const person = (holder: PermissionMatrix.Holder): PermissionMatrix.Subject => ({
  kind: "person",
  holder,
});

const token = (
  own: PermissionMatrix.Holder,
  owner: PermissionMatrix.Holder,
): PermissionMatrix.Subject => ({ kind: "token", own, owner });

const decide = PermissionMatrix.decide;

const statusOf = (
  subject: PermissionMatrix.Subject,
  action: Access.Action,
  facts: PermissionMatrix.Facts,
) => decide(subject, action, facts).status;

const level = (
  category: Access.Category,
  wanted: Access.Level,
  place: PermissionMatrix.Place,
): Access.MissingRight => ({
  kind: "level",
  category,
  level: wanted,
  scope: PermissionMatrix.scopeOf(place),
});

const ALLOW: PermissionMatrix.Decision = {
  status: "allow",
  reason: null,
  missing: [],
  cause: null,
};

const PERSON_ONLY: PermissionMatrix.Decision = {
  status: "deny",
  reason: "Sign in as a person to do this.",
  missing: [{ kind: "person" }],
  cause: "rights",
};

const beyondOwner = (missing: ReadonlyArray<Access.MissingRight>): PermissionMatrix.Decision => ({
  status: "deny",
  reason: "The token's owner lacks the rights for this.",
  missing,
  cause: "rights",
});

const beyondToken = (
  missing: ReadonlyArray<{
    readonly kind: "level";
    readonly category: Access.Category;
    readonly level: Access.GrantedLevel;
    readonly scope: Access.Scope;
  }>,
): PermissionMatrix.Decision => ({
  status: "deny",
  reason: "The token lacks the rights for this. Its owner can add them.",
  missing,
  cause: "rights",
  extend: Arr.map(missing, ({ category, level: wanted, scope }) => ({
    category,
    level: wanted,
    scope,
  })),
});

const LEVELS = ["none", "read", "write", "full"] as const;

const byString = Arr.sort(Order.String);

describe("access/PermissionMatrix", () => {
  it("clamps every category to the levels it has", () => {
    const clamped = Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
      Arr.map(LEVELS, (wanted) => PermissionMatrix.clamp(category, wanted)),
    );
    assert.deepStrictEqual(clamped, {
      console: ["none", "read", "write", "write"],
      power: ["read", "read", "write", "write"],
      data: ["none", "read", "write", "full"],
      config: ["none", "read", "write", "full"],
      network: ["read", "read", "write", "write"],
      access: ["none", "read", "write", "full"],
      node: ["none", "read", "write", "full"],
    });
    assert.deepStrictEqual(Arr.map(LEVELS, PermissionMatrix.rank), [0, 1, 2, 3]);
    assert.deepStrictEqual(
      PermissionMatrix.clampLevels({
        console: "full",
        power: "none",
        data: "full",
        config: "none",
        network: "none",
        access: "full",
        node: "full",
      }),
      {
        console: "write",
        power: "read",
        data: "full",
        config: "none",
        network: "read",
        access: "full",
        node: "full",
      },
    );
  });

  it("keeps the built-in roles at their decided levels: four in organisations, three on the node", () => {
    assert.deepStrictEqual(
      Arr.map(Access.BUILT_IN_ROLES, ({ levels, name }) => [name, levels.access, levels.node]),
      [
        ["Owner", "write", "none"],
        ["Host", "read", "none"],
        ["Operator", "read", "none"],
        ["Viewer", "read", "none"],
        ["Node Admin", "full", "full"],
        ["Node Operator", "none", "write"],
        ["Node Viewer", "none", "read"],
      ],
    );
    assert.deepStrictEqual(NODE_ADMIN, {
      console: "write",
      power: "write",
      data: "full",
      config: "full",
      network: "write",
      access: "full",
      node: "full",
    });
    assert.isTrue(
      Arr.every(Access.BUILT_IN_ROLES, ({ levels }) =>
        Record.every(
          PermissionMatrix.CATEGORIES,
          (_, category) => PermissionMatrix.clamp(category, levels[category]) === levels[category],
        ),
      ),
      "no built-in role names a level its category lacks",
    );
  });

  it("keeps Full to what leaves the recipe sandbox, cannot be undone, or runs the node", () => {
    const fullNeeds = Arr.flatMap(Access.Action.literals, (action) =>
      Arr.filterMap(
        PermissionMatrix.needsOf(action, { place: onPaper, customUnit: true }) ?? [],
        (need) =>
          need.kind === "level" && need.level === "full"
            ? Result.succeed(`${need.category}:${action}`)
            : Result.failVoid,
      ),
    );
    assert.deepStrictEqual(byString(fullNeeds), [
      "access:person.resetPassword",
      "access:person.view",
      "config:backupPolicy.delete",
      "config:backupPolicy.update",
      "config:build.cancel",
      "config:build.create",
      "config:org.update",
      "config:project.create",
      "config:project.delete",
      "config:unit.custom",
      "config:unit.delete",
      "data:backup.delete",
      "data:volume.delete",
      "data:volume.restore",
      "data:volume.setBackupPolicy",
      "node:node.settings.update",
      "node:org.delete",
      "node:org.setDomainVerification",
      "node:system.update",
      "node:systemBackup.create",
      "node:systemBackup.delete",
    ]);
    const operator = person(holding([inGames, OPERATOR]));
    assert.deepStrictEqual(
      [
        statusOf(operator, "power.update", { place: onPaper }),
        statusOf(operator, "backup.download", { place: onPaper }),
      ],
      ["allow", "allow"],
      "updating takes a safety backup first, and Data read already reads every file",
    );
  });

  it("lets the node cover everything, and nothing but the node cover the node", () => {
    const places = [NODE, inA, inGames, onPaper, onLobby, inWeb, inB];
    const matrix = (
      relation: (held: PermissionMatrix.Place, target: PermissionMatrix.Place) => boolean,
    ) =>
      Arr.map([NODE, inA, inGames, onPaper], (held) =>
        Arr.join(
          Arr.map(places, (target) => (relation(held, target) ? "x" : ".")),
          "",
        ),
      );
    assert.deepStrictEqual(matrix(PermissionMatrix.covers), [
      "xxxxxxx",
      ".xxxxx.",
      "..xxx..",
      "...x...",
    ]);
    assert.deepStrictEqual(matrix(PermissionMatrix.touches), [
      "xxxxxxx",
      "xxxxxx.",
      "xxxxx..",
      "xxxx...",
    ]);
    assert.deepStrictEqual(Arr.map([NODE, inA, inGames, onPaper], PermissionMatrix.scopeOf), [
      Access.NODE_SCOPE,
      Access.orgScope(orgA),
      Access.projectScope(games),
      Access.unitScope(paper),
    ]);
  });

  it("takes the highest covering level per category and inherits down the tree", () => {
    const holder = holding([inA, VIEWER], [inGames, OPERATOR], [onPaper, OWNER]);
    const levels = (target: PermissionMatrix.Place) =>
      Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
        PermissionMatrix.levelOn(holder, category, target),
      );
    assert.deepStrictEqual(levels(onPaper), OWNER);
    assert.deepStrictEqual(levels(onLobby), OPERATOR);
    assert.deepStrictEqual(levels(inGames), OPERATOR);
    assert.deepStrictEqual(levels(onSite), VIEWER);
    assert.deepStrictEqual(levels(inA), VIEWER);
    assert.deepStrictEqual(levels(NODE), PermissionMatrix.NO_LEVELS, "nothing inside covers it");
    assert.isTrue(PermissionMatrix.can(holder, "config", "full", onPaper));
    assert.isFalse(PermissionMatrix.can(holder, "config", "full", onLobby));
  });

  it("floors Power and Network at Read for whoever sees a place inside, never on the node", () => {
    const caretaker = holding([onPaper, only("data", "write")]);
    const levels = (target: PermissionMatrix.Place) =>
      Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
        PermissionMatrix.levelOn(caretaker, category, target),
      );
    const floorOnly = { ...PermissionMatrix.NO_LEVELS, power: "read", network: "read" } as const;
    assert.deepStrictEqual(levels(onPaper), { ...floorOnly, data: "write" });
    assert.deepStrictEqual(levels(inGames), floorOnly, "the project of a server they hold");
    assert.deepStrictEqual(levels(inA), floorOnly, "the organisation of a server they hold");
    assert.deepStrictEqual(levels(onLobby), PermissionMatrix.NO_LEVELS);
    assert.deepStrictEqual(levels(NODE), PermissionMatrix.NO_LEVELS, "the node has no floor");
    assert.deepStrictEqual(PermissionMatrix.nodeLevels(caretaker), PermissionMatrix.NO_LEVELS);
    assert.deepStrictEqual(
      Arr.map([onPaper, inGames, inA, onLobby, inB], (target) =>
        PermissionMatrix.sees(caretaker, target),
      ),
      [true, true, true, false, false],
    );
  });

  it("lets a role on the node reach every organisation, as a person", () => {
    const levels = (holder: PermissionMatrix.Holder, target: PermissionMatrix.Place) =>
      Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
        PermissionMatrix.levelOn(holder, category, target),
      );
    assert.deepStrictEqual(levels(ADMIN, onFar), NODE_ADMIN);
    assert.deepStrictEqual(levels(ADMIN, NODE), NODE_ADMIN);
    assert.deepStrictEqual(PermissionMatrix.nodeLevels(ADMIN), NODE_ADMIN);
    const watcher = holding([NODE, NODE_VIEWER]);
    assert.deepStrictEqual(levels(watcher, onFar), NODE_VIEWER);
    assert.deepStrictEqual(PermissionMatrix.nodeLevels(watcher), NODE_VIEWER);
    assert.isTrue(PermissionMatrix.sees(watcher, onSite));
    assert.deepStrictEqual(
      [
        statusOf(person(watcher), "org.read", { place: inB }),
        statusOf(person(watcher), "power.read", { place: onFar }),
        statusOf(person(watcher), "config.read", { place: onFar }),
      ],
      ["allow", "allow", "deny"],
    );
    assert.strictEqual(PermissionMatrix.organisationsSeen(person(ADMIN)), "all");
    assert.strictEqual(PermissionMatrix.organisationsSeen(person(watcher)), "all");
  });

  it("holds grant ceilings: nobody hands out a level they lack where it lands", () => {
    const operator = holding([inGames, OPERATOR]);
    const owner = holding([inGames, OWNER]);
    assert.isTrue(PermissionMatrix.coversRole(operator, VIEWER, inGames));
    assert.isTrue(PermissionMatrix.coversRole(operator, OPERATOR, onPaper));
    assert.isFalse(PermissionMatrix.coversRole(operator, OWNER, onPaper));
    assert.isFalse(PermissionMatrix.coversRole(operator, VIEWER, inWeb), "another project");
    assert.isFalse(PermissionMatrix.coversRole(owner, VIEWER, inA), "above where they hold it");

    assert.isFalse(
      PermissionMatrix.canGrantRoleOnScope(operator, VIEWER, inGames),
      "covering a role is not enough without Access write",
    );
    assert.isTrue(PermissionMatrix.canGrantRoleOnScope(owner, OWNER, onPaper));
    assert.isFalse(PermissionMatrix.canGrantRoleOnScope(owner, VIEWER, inWeb));
  });

  it("hands out roles on the node with Access full there, and within the giver's own rights", () => {
    const orgOwner = holding([inA, OWNER]);
    const nodeWriter = holding([NODE, { ...NODE_OPERATOR, access: "write" }]);
    const deputy = holding([NODE, { ...NODE_OPERATOR, access: "full" }]);
    assert.deepStrictEqual(
      Arr.map([orgOwner, nodeWriter, PEOPLE, deputy, ADMIN], (holder) => [
        PermissionMatrix.canGrantRoleOnScope(holder, NODE_VIEWER, NODE),
        PermissionMatrix.canGrantRoleOnScope(holder, NODE_OPERATOR, NODE),
        PermissionMatrix.canGrantRoleOnScope(holder, NODE_ADMIN, NODE),
        PermissionMatrix.canGrantRoleOnScope(holder, OWNER, inB),
      ]),
      [
        [false, false, false, false],
        [false, false, false, false],
        [false, false, false, false],
        [true, true, false, false],
        [true, true, true, true],
      ],
      "an organisation's Owner, Access write or Node levels alone, Node write, then Node Admin",
    );
    assert.isTrue(
      PermissionMatrix.canGrantRoleOnScope(nodeWriter, only("power", "read"), inB),
      "Access write on the node is Access write in every organisation",
    );

    const grants = (holder: PermissionMatrix.Holder, levels: Access.Levels) =>
      decide(person(holder), "member.grant", {
        place: NODE,
        handed: [{ place: NODE, levels }],
      });
    assert.deepStrictEqual(grants(ADMIN, NODE_ADMIN), ALLOW);
    assert.deepStrictEqual(grants(PEOPLE, NODE_VIEWER), {
      status: "deny",
      reason: "Missing rights.",
      missing: [level("node", "read", NODE)],
      cause: "ceiling",
    });
    assert.deepStrictEqual(
      grants(orgOwner, NODE_VIEWER),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("access", "full", NODE)],
        cause: "rights",
      },
      "without the call's own right, nothing of the role handed out is named",
    );
    assert.deepStrictEqual(
      Arr.map(
        ["role.create", "role.update", "role.delete", "member.grant", "member.remove"] as const,
        (action) => PermissionMatrix.needsOf(action, { place: NODE })?.[0],
      ),
      Arr.map(Arr.range(1, 5), (): PermissionMatrix.Need => ({
        kind: "level",
        category: "access",
        level: "full",
        place: NODE,
        ceiling: false,
      })),
    );
    assert.deepStrictEqual(
      PermissionMatrix.needsOf("member.update", { place: NODE, origin: inA }),
      [
        { kind: "level", category: "access", level: "full", place: NODE, ceiling: false },
        { kind: "level", category: "access", level: "write", place: inA, ceiling: false },
      ],
      "moving someone from an organisation onto the node takes each end's own level",
    );
    assert.deepStrictEqual(PermissionMatrix.needsOf("role.create", { place: inGames }), [
      { kind: "level", category: "access", level: "write", place: inA, ceiling: false },
    ]);
  });

  it("rechecks every holder when a role is edited", () => {
    const raised = { ...VIEWER, data: "full" } as const;
    const editing = { place: inA, handed: [{ place: onSite, levels: raised }] };
    const decision = decide(person(holding([inA, OPERATOR])), "role.update", editing);
    assert.strictEqual(decision.status, "deny");
    assert.strictEqual(decision.cause, "rights", "Access write on the organisation is missing too");
    assert.deepStrictEqual(
      decide(person(holding([inA, { ...OPERATOR, access: "write" }])), "role.update", editing),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("data", "full", onSite)],
        cause: "ceiling",
      },
    );
    assert.strictEqual(
      statusOf(person(holding([inA, OWNER])), "role.update", { place: inA, handed: [] }),
      "allow",
      "nobody holds it yet",
    );
    const nodeRole = { ...NODE_VIEWER, node: "write" } as const;
    assert.deepStrictEqual(
      decide(person(holding([NODE, { ...NODE_VIEWER, access: "full" }])), "role.update", {
        place: NODE,
        handed: [{ place: NODE, levels: nodeRole }],
      }),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("node", "write", NODE)],
        cause: "ceiling",
      },
      "a node role is raised only to what its editor holds on the node",
    );
  });

  it("allows or refuses a person, naming what is missing", () => {
    const operator = person(holding([inGames, OPERATOR]));
    assert.deepStrictEqual(decide(operator, "power.restart", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(decide(operator, "config.write", { place: onPaper }), {
      status: "deny",
      reason: "Missing rights.",
      missing: [level("config", "write", onPaper)],
      cause: "rights",
    });
    assert.deepStrictEqual(
      decide(operator, "org.read", { place: inB }),
      PermissionMatrix.NO_TARGET,
    );
    assert.strictEqual(statusOf(operator, "org.read", { place: inA }), "allow");
    assert.deepStrictEqual(decide(operator, "org.setBudget", { place: inA }), {
      status: "deny",
      reason: "Missing rights.",
      missing: [level("node", "write", NODE)],
      cause: "rights",
    });
    assert.strictEqual(statusOf(person(ADMIN), "org.setBudget", { place: inA }), "allow");
    assert.deepStrictEqual(decide(operator, "power.restart", {}), {
      status: "deny",
      reason: "The target does not exist.",
      missing: [],
      cause: "target",
    });
    assert.isUndefined(
      PermissionMatrix.needsOf("unit.delete", { place: inA }),
      "an organisation has no project",
    );
    assert.strictEqual(
      decide(person(ADMIN), "power.restart", { place: inGames }).cause,
      "target",
      "a server's action lands on a server, never on its project",
    );
  });

  it("maps each node action to the level it takes on the node", () => {
    const onNode = (action: Access.Action) =>
      Arr.filterMap(PermissionMatrix.needsOf(action, { place: inA, handed: [] }) ?? [], (need) =>
        need.kind === "level" && need.place.kind === "node"
          ? Result.succeed(`${need.category}:${need.level}`)
          : Result.failVoid,
      );
    const none: Readonly<Record<string, ReadonlyArray<string>>> = {};
    const grouped = Arr.reduce(Access.Action.literals, none, (groups, action) =>
      Arr.reduce(onNode(action), groups, (acc, need) => ({
        ...acc,
        [need]: [...(acc[need] ?? []), action],
      })),
    );
    assert.deepStrictEqual(Record.map(grouped, byString), {
      "node:read": byString([
        "node.health.read",
        "node.operations.read",
        "system.read",
        "system.builds.read",
      ]),
      "node:write": byString([
        "org.create",
        "org.setBudget",
        "org.addPortRange",
        "org.releasePortRange",
        "org.setPortRanges",
        "org.setRecipePolicy",
        "recipe.write",
        "system.builds.update",
        "gateway.reconcile",
        "node.alerts.update",
      ]),
      "node:full": byString([
        "node.settings.update",
        "system.update",
        "systemBackup.create",
        "systemBackup.delete",
        "org.setDomainVerification",
        "org.delete",
      ]),
      "access:read": ["person.list"],
      "access:write": byString(["person.create", "person.update", "person.revokeSessions"]),
      "access:full": ["person.resetPassword", "person.view"],
    });
  });

  it("refuses a node action for what is missing, never as a target that does not exist", () => {
    const nobody = person(holding());
    const owner = person(holding([inA, OWNER]));
    for (const subject of [nobody, owner]) {
      assert.deepStrictEqual(decide(subject, "system.update", {}), {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("node", "full", NODE)],
        cause: "rights",
      });
      assert.deepStrictEqual(decide(subject, "person.list", {}).missing, [
        level("access", "read", NODE),
      ]);
    }
    const viewer = person(holding([NODE, NODE_VIEWER]));
    const operator = person(holding([NODE, NODE_OPERATOR]));
    const probe = (action: Access.Action) =>
      Arr.map([viewer, operator, person(ADMIN)], (subject) =>
        statusOf(subject, action, { place: inA }),
      );
    assert.deepStrictEqual(probe("node.health.read"), ["allow", "allow", "allow"]);
    assert.deepStrictEqual(probe("org.setBudget"), ["deny", "allow", "allow"]);
    assert.deepStrictEqual(probe("org.delete"), ["deny", "deny", "allow"]);
    assert.deepStrictEqual(probe("person.list"), ["deny", "deny", "allow"]);
    assert.deepStrictEqual(
      Arr.map(
        ["person.list", "person.create", "person.update", "person.revokeSessions"] as const,
        (action) => statusOf(person(PEOPLE), action, { place: inA }),
      ),
      ["allow", "allow", "allow", "allow"],
    );
    assert.strictEqual(statusOf(person(PEOPLE), "system.read", {}), "deny");
  });

  it("lets a password reset in only as someone the resetter covers whole", () => {
    const resets = (subject: PermissionMatrix.Subject, held: PermissionMatrix.Holder) =>
      decide(subject, "person.resetPassword", { letIn: held.grants });
    assert.deepStrictEqual(resets(person(PEOPLE), holding()), ALLOW, "they hold nothing");
    assert.deepStrictEqual(resets(person(PEOPLE), holding([onPaper, VIEWER])), {
      status: "deny",
      reason: "Missing rights.",
      missing: [
        level("console", "read", onPaper),
        level("data", "read", onPaper),
        level("config", "read", onPaper),
      ],
      cause: "ceiling",
    });
    assert.deepStrictEqual(resets(person(PEOPLE), ADMIN).cause, "ceiling");
    assert.deepStrictEqual(resets(person(ADMIN), ADMIN), ALLOW);
    assert.deepStrictEqual(resets(person(ADMIN), holding([inB, OWNER], [onPaper, VIEWER])), ALLOW);
    assert.deepStrictEqual(
      resets(person(holding([inA, OWNER])), holding([onPaper, VIEWER])).missing,
      [level("access", "full", NODE)],
      "covering the person is not enough without Access full on the node",
    );
  });

  it("names only a reset's own right to whoever lacks it, and what the person holds after", () => {
    const resets = (subject: PermissionMatrix.Subject, held: PermissionMatrix.Holder) =>
      decide(subject, "person.resetPassword", { letIn: held.grants });
    assert.deepStrictEqual(
      resets(person(holding()), ADMIN),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("access", "full", NODE)],
        cause: "rights",
      },
      "nothing of what a Node Admin holds is told to someone with no business resetting it",
    );
    assert.deepStrictEqual(
      resets(person(holding([inA, OWNER])), holding([inB, OWNER])),
      resets(person(holding([inA, OWNER])), holding()),
      "nor whether they hold anything, anywhere",
    );
    assert.deepStrictEqual(resets(person(PEOPLE), ADMIN), {
      status: "deny",
      reason: "Missing rights.",
      missing: [
        level("console", "write", NODE),
        level("power", "write", NODE),
        level("data", "full", NODE),
        level("config", "full", NODE),
        level("network", "write", NODE),
        level("node", "full", NODE),
      ],
      cause: "ceiling",
    });
    assert.deepStrictEqual(
      resets(person(holding([inA, OWNER])), holding([inB, OWNER])),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("access", "full", NODE)],
        cause: "rights",
      },
      "a place the person holds that the resetter cannot see is no missing target",
    );
    // A new password is a way in as somebody who exists: no token gets one, whatever it holds,
    // and no link is offered for it.
    assert.deepStrictEqual(
      resets(token(holding([NODE, only("node", "read")]), ADMIN), holding([onPaper, VIEWER])),
      PERSON_ONLY,
    );
    assert.deepStrictEqual(resets(token(ADMIN, ADMIN), holding([onPaper, VIEWER])), PERSON_ONLY);
    assert.deepStrictEqual(
      resets(token(holding([NODE, NODE_ADMIN]), holding([inA, OWNER])), ADMIN),
      PERSON_ONLY,
    );
  });

  it("leaves changing an alert to whoever operates where it is filed", () => {
    const viewer = person(holding([inGames, VIEWER]));
    const operator = person(holding([inGames, OPERATOR]));
    for (const place of [onPaper, inGames]) {
      assert.strictEqual(statusOf(operator, "alert.update", { place }), "allow");
      assert.deepStrictEqual(decide(viewer, "alert.update", { place }), {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("power", "write", place)],
        cause: "rights",
      });
    }
    assert.strictEqual(decide(operator, "alert.update", { place: onFar }).cause, "target");
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, OPERATOR])), "alert.update", {
        place: onPaper,
      }),
      beyondToken([{ kind: "level", category: "power", level: "write", scope: `unit:${paper}` }]),
    );
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, VIEWER])), "alert.update", {
        place: onPaper,
      }),
      beyondOwner([level("power", "write", onPaper)]),
      "its owner only reads the alert too",
    );

    const nodeAlert = (subject: PermissionMatrix.Subject) =>
      statusOf(subject, "node.alerts.update", {});
    assert.deepStrictEqual(
      Arr.map(
        [
          operator,
          person(ADMIN),
          person(holding([NODE, NODE_OPERATOR])),
          person(holding([NODE, NODE_VIEWER])),
          token(holding([NODE, only("node", "write")]), ADMIN),
          token(holding([NODE, only("node", "read")]), ADMIN),
        ],
        nodeAlert,
      ),
      ["deny", "allow", "allow", "deny", "allow", "deny"],
      "an alert about the node: whoever holds Node write, a token too",
    );
  });

  it("checks scoped full actions on the project, not on the server", () => {
    const serverOwner = person(holding([onPaper, OWNER]));
    const projectOwner = person(holding([inGames, OWNER]));
    const deletes = (subject: PermissionMatrix.Subject) =>
      decide(subject, "unit.delete", { place: onPaper });
    assert.deepStrictEqual(deletes(serverOwner).missing, [level("config", "write", inGames)]);
    assert.strictEqual(deletes(projectOwner).status, "allow");

    const dataFull = { ...VIEWER, data: "full" } as const;
    const volume = { place: inGames, mounters: [onPaper, onLobby] };
    assert.strictEqual(
      statusOf(person(holding([onPaper, dataFull])), "volume.delete", volume),
      "deny",
      "Data full on one mounter is not Data full on the project",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, dataFull])), "volume.delete", volume),
      "allow",
    );
    assert.deepStrictEqual(
      decide(person(holding([inGames, dataFull], [onPaper, OPERATOR])), "volume.restore", volume)
        .missing,
      [level("power", "write", onLobby)],
      "every mounter is stopped and started: Power write on each",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, dataFull], [inGames, OPERATOR])), "volume.restore", volume),
      "allow",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, dataFull])), "volume.restore", {
        place: inGames,
        mounters: [],
      }),
      "allow",
      "a volume nobody mounts stops nobody",
    );
  });

  it("needs Data write and Power write for save and restart", () => {
    const dataOnly = { ...VIEWER, data: "write" } as const;
    const powerOnly = { ...VIEWER, power: "write" } as const;
    const saves = (levels: Access.Levels) =>
      decide(person(holding([onPaper, levels])), "files.saveAndRestart", { place: onPaper });
    assert.deepStrictEqual(saves(dataOnly).missing, [level("power", "write", onPaper)]);
    assert.deepStrictEqual(saves(powerOnly).missing, [level("data", "write", onPaper)]);
    assert.strictEqual(saves(OPERATOR).status, "allow");
    assert.strictEqual(
      statusOf(person(holding([onPaper, dataOnly])), "files.write", { place: onPaper }),
      "allow",
    );
  });

  it("runs a command in a server for whoever may write its console, data and secrets", () => {
    const runs = (levels: Access.Levels) =>
      decide(person(holding([inGames, levels])), "console.exec", { place: onPaper });
    assert.strictEqual(runs(HOST).status, "allow");
    assert.strictEqual(runs(OWNER).status, "allow");
    assert.deepStrictEqual(runs(OPERATOR).missing, [level("config", "write", onPaper)]);
    assert.deepStrictEqual(runs({ ...HOST, data: "read" }).missing, [
      level("data", "write", onPaper),
    ]);
    assert.deepStrictEqual(runs({ ...HOST, console: "read" }).missing, [
      level("console", "write", onPaper),
    ]);
    assert.deepStrictEqual(
      decide(person(holding([inGames, OWNER])), "console.exec", { place: inGames }),
      PermissionMatrix.NO_TARGET,
    );
  });

  it("reveals a secret to whoever may write it, a token included", () => {
    const reveals = (subject: PermissionMatrix.Subject) =>
      decide(subject, "secret.reveal", { place: onPaper });
    assert.strictEqual(reveals(person(holding([inGames, OWNER]))).status, "allow");
    assert.deepStrictEqual(reveals(person(holding([inGames, OPERATOR]))).missing, [
      level("config", "write", onPaper),
    ]);
    assert.strictEqual(reveals(person(holding([inGames, HOST]))).status, "allow");
    assert.deepStrictEqual(reveals(token(holding([inA, OWNER]), holding([inA, OWNER]))), ALLOW);
    assert.deepStrictEqual(
      reveals(token(holding([inA, VIEWER]), holding([inA, OWNER]))),
      beyondToken([{ kind: "level", category: "config", level: "write", scope: `unit:${paper}` }]),
    );
  });

  it("allows a token what both it and its owner hold, and names what to add within its owner's", () => {
    const owner = holding([inA, OWNER]);
    const agent = token(holding([inGames, OPERATOR]), owner);
    assert.deepStrictEqual(decide(agent, "power.restart", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(
      decide(agent, "unit.delete", { place: onPaper }),
      beyondToken([
        { kind: "level", category: "config", level: "write", scope: `project:${games}` },
      ]),
    );
    const reader = token(holding([inA, VIEWER]), owner);
    assert.deepStrictEqual(
      decide(reader, "volume.restore", { place: inGames, mounters: [onPaper, onLobby] }),
      beyondToken([
        { kind: "level", category: "data", level: "full", scope: `project:${games}` },
        { kind: "level", category: "power", level: "write", scope: `unit:${paper}` },
        { kind: "level", category: "power", level: "write", scope: `unit:${lobby}` },
      ]),
      "exactly the level grants that let it through, each where it is needed",
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onSite }),
      PermissionMatrix.NO_TARGET,
      "its owner holds the site, its own grants reach nothing of it",
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onFar }),
      PermissionMatrix.NO_TARGET,
    );
    assert.strictEqual(
      statusOf(token(holding([onPaper, VIEWER]), owner), "unit.create", { place: inGames }),
      "deny",
      "a grant inside the project reaches it",
    );
    assert.notDeepEqual(
      decide(token(holding([onPaper, VIEWER]), owner), "unit.create", { place: inGames }),
      PermissionMatrix.NO_TARGET,
    );

    const outgrown = token(holding([inGames, OWNER]), holding([inGames, VIEWER]));
    assert.deepStrictEqual(
      decide(outgrown, "power.restart", { place: onPaper }),
      beyondOwner([level("power", "write", onPaper)]),
      "a token never acts above its owner, whatever its grants still say",
    );
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, VIEWER])), "config.write", {
        place: onPaper,
      }),
      beyondOwner([level("config", "write", onPaper)]),
      "what the owner lacks too is not offered to add",
    );
  });

  it("lets a level grant carry its category on its place, and the floors that seeing it brings", () => {
    const agent = token(holding([onPaper, only("power", "write")]), holding([inA, OWNER]));
    assert.deepStrictEqual(decide(agent, "power.restart", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(
      decide(agent, "console.write", { place: onPaper }),
      beyondToken([{ kind: "level", category: "console", level: "write", scope: `unit:${paper}` }]),
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onLobby }),
      PermissionMatrix.NO_TARGET,
    );
    assert.deepStrictEqual(decide(agent, "network.read", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(decide(agent, "org.read", { place: inA }), ALLOW);
  });

  it("lets a token run node-wide and system actions when both it and its owner hold them", () => {
    const system = token(holding([NODE, only("node", "full")]), ADMIN);
    assert.deepStrictEqual(decide(system, "system.update", {}), ALLOW);
    assert.deepStrictEqual(decide(system, "org.delete", { place: inB }), ALLOW);
    assert.deepStrictEqual(
      decide(system, "person.create", {}),
      beyondToken([{ kind: "level", category: "access", level: "write", scope: "node" }]),
    );
    const delegate = token(holding([NODE, NODE_ADMIN]), ADMIN);
    for (const action of Access.Action.literals) {
      const facts: PermissionMatrix.Facts = {
        place: onPaper,
        origin: onPaper,
        mounters: [onPaper],
        handed: [{ place: onPaper, levels: VIEWER }],
      };
      const personal = Arr.some(
        PermissionMatrix.needsOf(action, facts) ?? [],
        (need) => need.kind === "person",
      );
      const allowed = personal ? PERSON_ONLY : decide(person(ADMIN), action, facts);
      assert.deepStrictEqual(decide(delegate, action, facts), allowed, action);
    }
    assert.deepStrictEqual(
      decide(token(holding([inA, OWNER]), ADMIN), "system.update", {}),
      beyondToken([{ kind: "level", category: "node", level: "full", scope: "node" }]),
      "the node is never hidden from a token: it is told what to add",
    );
    assert.deepStrictEqual(
      decide(token(holding([NODE, NODE_ADMIN]), holding([inA, OWNER])), "system.update", {}),
      beyondOwner([level("node", "full", NODE)]),
      "a Node Admin grant whose owner is no Node Admin",
    );
    assert.deepStrictEqual(
      decide(token(holding([NODE, NODE_ADMIN]), holding([inA, OWNER])), "power.restart", {
        place: onPaper,
      }),
      ALLOW,
      "within its owner's organisation it still acts",
    );
  });

  it("keeps a person's own account to the person: no token mints, widens or answers for it", () => {
    const agent = token(holding([NODE, NODE_ADMIN]), ADMIN);
    const personOnly = [
      "token.list",
      "token.mint",
      "token.update",
      "token.revoke",
      "session.revoke",
      "invite.accept",
      "pin.update",
    ] as const;
    // And a way in as somebody who exists: refused to every token, allowed to whoever covers them.
    const noToken = [...personOnly, "person.resetPassword", "person.view"] as const;
    assert.deepStrictEqual(
      Arr.map(noToken, (action) => decide(agent, action, {})),
      Arr.map(noToken, () => PERSON_ONLY),
    );
    assert.deepStrictEqual(
      Arr.map(personOnly, (action) => statusOf(person(holding()), action, {})),
      Arr.map(personOnly, () => "allow"),
    );
    assert.deepStrictEqual(
      Arr.filter(Access.Action.literals, (action) =>
        Arr.some(
          PermissionMatrix.needsOf(action, { place: onPaper, handed: [] }) ?? [],
          (need) => need.kind === "person",
        ),
      ),
      Arr.filter(Access.Action.literals, (action) => Arr.contains(noToken, action)),
      "and nothing else",
    );
  });

  it("keeps a person from minting a token above their own rights", () => {
    const owner = holding([inGames, OPERATOR]);
    const minting = (levels: Access.Levels, place: PermissionMatrix.Place) =>
      decide(person(owner), "token.mint", { handed: [{ place, levels }] });
    assert.deepStrictEqual(minting(OPERATOR, onPaper), ALLOW);
    assert.deepStrictEqual(minting(only("power", "write"), onPaper), ALLOW);
    assert.deepStrictEqual(
      [minting(OWNER, onPaper).status, minting(OWNER, onPaper).cause],
      ["deny", "ceiling"],
    );
    assert.deepStrictEqual(minting(VIEWER, inWeb), PermissionMatrix.NO_TARGET);
    assert.deepStrictEqual(
      minting(only("node", "read"), NODE),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [
          level("power", "read", NODE),
          level("network", "read", NODE),
          level("node", "read", NODE),
        ],
        cause: "ceiling",
      },
      "the node is no secret, and it is beyond them, the floors a level grant brings included",
    );
    assert.deepStrictEqual(
      decide(person(ADMIN), "token.mint", {
        handed: [
          { place: NODE, levels: NODE_ADMIN },
          { place: inB, levels: only("node", "full") },
        ],
      }),
      ALLOW,
    );
    assert.deepStrictEqual(
      decide(person(holding([inB, OWNER])), "token.mint", {
        handed: [{ place: inA, levels: VIEWER }],
      }),
      PermissionMatrix.NO_TARGET,
      "a place handed out on that the minter cannot see does not exist for them",
    );
  });

  it("checks a move on both ends and a grant where it lands", () => {
    const mover = person(holding([inGames, OWNER]));
    const moving = (to: PermissionMatrix.Place) =>
      decide(mover, "member.update", {
        place: to,
        origin: onPaper,
        handed: [{ place: to, levels: OPERATOR }],
      });
    assert.strictEqual(moving(onLobby).status, "allow");
    assert.strictEqual(moving(inGames).status, "allow");
    assert.deepStrictEqual(moving(inWeb), PermissionMatrix.NO_TARGET, "a place they do not see");
    assert.deepStrictEqual(
      decide(mover, "member.update", {
        place: NODE,
        origin: onPaper,
        handed: [{ place: NODE, levels: OPERATOR }],
      }),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [level("access", "full", NODE)],
        cause: "rights",
      },
      "the node is no secret, and it is beyond them: they are told the right the move takes",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, OWNER], [onSite, VIEWER])), "member.update", {
        place: onPaper,
        origin: onSite,
        handed: [{ place: onPaper, levels: VIEWER }],
      }),
      "deny",
      "no Access write where the member leaves",
    );
    assert.deepStrictEqual(
      decide(mover, "member.update", {
        place: onPaper,
        origin: onSite,
        handed: [{ place: onPaper, levels: VIEWER }],
      }),
      PermissionMatrix.NO_TARGET,
      "a membership on a server they do not see is not there for them",
    );

    const inviter = person(holding([inGames, { ...OPERATOR, access: "write" }]));
    const granting = (levels: Access.Levels) =>
      decide(inviter, "member.grant", { place: onPaper, handed: [{ place: onPaper, levels }] });
    assert.strictEqual(granting(OPERATOR).status, "allow");
    assert.deepStrictEqual([granting(OWNER).status, granting(OWNER).cause], ["deny", "ceiling"]);
  });

  it("says another server uses a volume, never which one the caller cannot see", () => {
    const volume = { place: inGames, mounters: [onPaper, onLobby] };
    const lobbyAdmin = holding([onLobby, OWNER]);
    assert.deepStrictEqual(decide(person(lobbyAdmin), "volume.restore", volume), {
      status: "deny",
      reason: "Missing rights. Another server uses this volume.",
      missing: [level("data", "full", inGames)],
      cause: "rights",
    });
    const agent = token(holding([inGames, VIEWER]), holding([inGames, OWNER]));
    assert.deepStrictEqual(
      decide(
        token(holding([onLobby, VIEWER]), holding([inGames, OWNER])),
        "volume.restore",
        volume,
      ),
      {
        status: "deny",
        reason:
          "The token lacks the rights for this. Its owner can add them. Another server uses this volume.",
        missing: [level("data", "full", inGames), level("power", "write", onLobby)],
        cause: "rights",
        extend: undefined,
      },
      "nor offers to extend a token onto it",
    );
    assert.deepStrictEqual(
      decide(agent, "volume.restore", volume).missing,
      [
        level("data", "full", inGames),
        level("power", "write", onPaper),
        level("power", "write", onLobby),
      ],
      "whoever sees the project is told every server",
    );
  });

  it("names nothing the caller cannot see, whichever fact of any action holds it", () => {
    const hidden = (scope: Access.Scope) => scope.includes(far) || scope.includes(orgB);
    const subjects = [
      person(holding([inA, OWNER])),
      person(holding([onPaper, VIEWER])),
      token(holding([onPaper, VIEWER]), holding([inA, OWNER])),
      token(holding([inA, OWNER]), holding([inA, OWNER])),
    ];
    const facts: ReadonlyArray<PermissionMatrix.Facts> = [
      { place: onPaper, origin: onFar },
      { place: inGames, mounters: [onPaper, onFar] },
      { place: onPaper, handed: [{ place: onFar, levels: OWNER }] },
      { place: onPaper, letIn: [{ place: inB, levels: OWNER }] },
      { place: onPaper, alsoPlaces: [onFar] },
      { place: onPaper, altPlace: onFar },
      { place: onFar, altPlace: onPaper },
    ];
    const named = Arr.flatMap(Access.Action.literals, (action) =>
      Arr.flatMap(subjects, (subject) =>
        facts.flatMap((fact, index) => {
          const decision = decide(subject, action, fact);
          const scopes = [
            ...Arr.flatMap(decision.missing, (right) =>
              right.kind === "person" ? [] : [right.scope],
            ),
            ...Arr.map(decision.extend ?? [], (grant) => grant.scope),
          ];
          return Arr.filter(scopes, hidden).length > 0 ? [`${action}, facts ${index}`] : [];
        }),
      ),
    );
    assert.deepStrictEqual(named, []);
  });

  it("keeps custom workloads to Configuration full, and recipe servers to write", () => {
    const host = person(holding([inGames, HOST]));
    const owner = person(holding([inGames, OWNER]));
    const onProject = { place: inGames };
    const recipeWork = ["unit.create", "volume.create"] as const;
    assert.deepStrictEqual(
      Arr.map(recipeWork, (action) => statusOf(host, action, onProject)),
      ["allow", "allow"],
    );
    const customWork = ["unit.custom", "build.create", "build.cancel"] as const;
    assert.deepStrictEqual(
      Arr.map(customWork, (action) => decide(host, action, onProject).missing),
      Arr.map(customWork, () => [level("config", "full", inGames)]),
    );
    assert.deepStrictEqual(
      Arr.map(customWork, (action) => statusOf(owner, action, onProject)),
      ["allow", "allow", "allow"],
    );
    const deletes = (subject: PermissionMatrix.Subject, customUnit: boolean) =>
      decide(subject, "unit.delete", { place: onPaper, customUnit });
    assert.strictEqual(deletes(host, false).status, "allow", "a recipe server");
    assert.deepStrictEqual(deletes(host, true).missing, [level("config", "full", inGames)]);
    assert.strictEqual(deletes(owner, true).status, "allow");
  });

  it("refuses custom workloads to everyone where only recipes run, but not deleting them", () => {
    const recipesOnly = { place: inGames, recipesOnly: true };
    const refused: PermissionMatrix.Decision = {
      status: "deny",
      reason: "This organisation only runs recipes.",
      missing: [],
      cause: "rights",
    };
    for (const subject of [person(holding([inA, OWNER])), person(ADMIN)]) {
      assert.deepStrictEqual(decide(subject, "unit.custom", recipesOnly), refused);
      assert.deepStrictEqual(decide(subject, "build.create", recipesOnly), refused);
      assert.deepStrictEqual(
        decide(subject, "console.exec", { place: onPaper, recipesOnly: true }),
        refused,
      );
      assert.strictEqual(statusOf(subject, "unit.create", recipesOnly), "allow");
      assert.strictEqual(
        statusOf(subject, "unit.delete", { place: onPaper, recipesOnly: true, customUnit: true }),
        "allow",
      );
    }
    assert.isTrue(PermissionMatrix.bindsRecipePolicy("unit.custom"));
    assert.isFalse(PermissionMatrix.bindsRecipePolicy("unit.delete"));
  });

  it("weighs an organisation's backup policies exactly as the organisation itself", () => {
    for (const levels of [OWNER, OPERATOR, VIEWER]) {
      const standing = holding([inA, levels]);
      for (const subject of [person(standing), token(standing, holding([inA, OWNER]))]) {
        for (const action of ["backupPolicy.update", "backupPolicy.delete"] as const) {
          assert.deepStrictEqual(
            decide(subject, action, { place: inA }),
            decide(subject, "org.update", { place: inA }),
            action,
          );
        }
      }
    }
  });

  it("tells which organisations a caller sees, and which ones change what it may do", () => {
    const tenant = holding([inA, OWNER]);
    const both = holding([inA, VIEWER], [inB, VIEWER]);
    const seen = (subject: PermissionMatrix.Subject) => PermissionMatrix.organisationsSeen(subject);
    const affecting = (subject: PermissionMatrix.Subject) =>
      PermissionMatrix.organisationsAffecting(subject);
    assert.deepStrictEqual(
      Arr.map(
        [
          person(ADMIN),
          person(tenant),
          person(holding()),
          token(holding([NODE, NODE_VIEWER]), tenant),
          token(holding([inA, VIEWER]), ADMIN),
          token(holding([NODE, only("node", "read")]), ADMIN),
          token(both, holding([inB, VIEWER])),
        ],
        (subject) => [seen(subject), affecting(subject)],
      ),
      [
        ["all", "all"],
        [new Set([orgA]), new Set([orgA])],
        [new Set<Ids.OrgId>(), new Set<Ids.OrgId>()],
        [new Set([orgA]), "all"],
        [new Set([orgA]), "all"],
        ["all", "all"],
        [new Set([orgB]), new Set([orgA, orgB])],
      ],
    );
    assert.deepStrictEqual(
      Arr.map(
        [
          [token(holding([inA, VIEWER]), ADMIN), onPaper],
          [token(holding([inA, VIEWER]), ADMIN), onFar],
          [token(holding([onPaper, VIEWER]), tenant), inGames],
          [token(holding([NODE, NODE_VIEWER]), tenant), onFar],
          [person(ADMIN), NODE],
        ] as const,
        ([subject, target]) => PermissionMatrix.reach(subject, target),
      ),
      ["covers", "none", "touches", "none", "covers"],
      "a token reaches no further than the lesser of it and its owner",
    );
  });
});
