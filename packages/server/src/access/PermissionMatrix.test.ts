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

const inA: PermissionMatrix.Place = { kind: "org", org: orgA };
const inB: PermissionMatrix.Place = { kind: "org", org: orgB };
const inGames: PermissionMatrix.Place = { kind: "project", org: orgA, project: games };
const inWeb: PermissionMatrix.Place = { kind: "project", org: orgA, project: web };
const onPaper: PermissionMatrix.Place = { kind: "unit", org: orgA, project: games, unit: paper };
const onLobby: PermissionMatrix.Place = { kind: "unit", org: orgA, project: games, unit: lobby };
const onSite: PermissionMatrix.Place = { kind: "unit", org: orgA, project: web, unit: site };
const onFar: PermissionMatrix.Place = { kind: "unit", org: orgB, project: elsewhere, unit: far };

const [OWNER, HOST, OPERATOR, VIEWER] = Arr.map(Access.BUILT_IN_ROLES, (role) => role.levels);

const role = (levels: Access.Levels | undefined): Access.Levels => {
  assert.isDefined(levels);
  return levels;
};

const holding = (
  ...grants: ReadonlyArray<readonly [PermissionMatrix.Place, Access.Levels | undefined]>
) => ({
  nodeAdmin: false,
  grants: Arr.map(grants, ([place, levels]): PermissionMatrix.Grant => ({
    place,
    levels: role(levels),
  })),
});

const person = (holder: PermissionMatrix.Holder): PermissionMatrix.Subject => ({
  kind: "person",
  holder,
});
const NODE_ADMIN: PermissionMatrix.Holder = { nodeAdmin: true, grants: [] };

const token = (
  own: PermissionMatrix.Holder,
  owner: PermissionMatrix.Holder,
): PermissionMatrix.Subject => ({
  kind: "token",
  own,
  owner,
});

const statusOf = (
  subject: PermissionMatrix.Subject,
  action: Access.Action,
  facts: PermissionMatrix.Facts,
) => PermissionMatrix.decide(subject, action, facts).status;

const LEVELS = ["none", "read", "write", "full"] as const;

describe("access/PermissionMatrix", () => {
  it("clamps every category to the levels it has", () => {
    const clamped = Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
      Arr.map(LEVELS, (level) => PermissionMatrix.clamp(category, level)),
    );
    assert.deepStrictEqual(clamped, {
      console: ["none", "read", "write", "write"],
      power: ["read", "read", "write", "write"],
      data: ["none", "read", "write", "full"],
      config: ["none", "read", "write", "full"],
      network: ["read", "read", "write", "write"],
      access: ["none", "read", "write", "write"],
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
      }),
      {
        console: "write",
        power: "read",
        data: "full",
        config: "none",
        network: "read",
        access: "write",
      },
    );
  });

  it("keeps the four built-in roles at their decided levels", () => {
    assert.deepStrictEqual(
      Arr.map(Access.BUILT_IN_ROLES, ({ id, levels, name }) => [id, name, levels]),
      [
        [
          "rol_00000000000000000000000001",
          "Owner",
          {
            console: "write",
            power: "write",
            data: "full",
            config: "full",
            network: "write",
            access: "write",
          },
        ],
        [
          "rol_00000000000000000000000004",
          "Host",
          {
            console: "write",
            power: "write",
            data: "full",
            config: "write",
            network: "write",
            access: "read",
          },
        ],
        [
          "rol_00000000000000000000000002",
          "Operator",
          {
            console: "write",
            power: "write",
            data: "write",
            config: "read",
            network: "read",
            access: "read",
          },
        ],
        [
          "rol_00000000000000000000000003",
          "Viewer",
          {
            console: "read",
            power: "read",
            data: "read",
            config: "read",
            network: "read",
            access: "read",
          },
        ],
      ],
    );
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

  it("keeps Full to what leaves the recipe sandbox or cannot be undone", () => {
    const fullNeeds = Arr.flatMap(Access.Action.literals, (action) =>
      Arr.filterMap(
        PermissionMatrix.needsOf(action, { place: onPaper, customUnit: true }) ?? [],
        (need) =>
          need.kind === "level" && need.level === "full"
            ? Result.succeed(`${need.category}:${action}`)
            : Result.failVoid,
      ),
    );
    assert.deepStrictEqual(Arr.sort(fullNeeds, Order.String), [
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

  it("lets a role cover its place and everything inside it, and touch what contains it", () => {
    const places = [inA, inGames, onPaper, onLobby, inWeb, inB];
    const matrix = (
      relation: (held: PermissionMatrix.Place, target: PermissionMatrix.Place) => boolean,
    ) =>
      Arr.map([inA, inGames, onPaper], (held) =>
        Arr.join(
          Arr.map(places, (target) => (relation(held, target) ? "x" : ".")),
          "",
        ),
      );
    assert.deepStrictEqual(matrix(PermissionMatrix.covers), ["xxxxx.", ".xxx..", "..x..."]);
    assert.deepStrictEqual(matrix(PermissionMatrix.touches), ["xxxxx.", "xxxx..", "xxx..."]);
    assert.deepStrictEqual(Arr.map([inA, inGames, onPaper], PermissionMatrix.scopeOf), [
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
    assert.deepStrictEqual(levels(onPaper), role(OWNER));
    assert.deepStrictEqual(levels(onLobby), role(OPERATOR));
    assert.deepStrictEqual(levels(inGames), role(OPERATOR));
    assert.deepStrictEqual(levels(onSite), role(VIEWER));
    assert.deepStrictEqual(levels(inA), role(VIEWER));
    assert.isTrue(PermissionMatrix.can(holder, "config", "full", onPaper));
    assert.isFalse(PermissionMatrix.can(holder, "config", "full", onLobby));
  });

  it("floors Power and Network at Read for whoever sees the place, and for nobody else", () => {
    const caretaker = holding([
      onPaper,
      {
        console: "none",
        power: "none",
        data: "write",
        config: "none",
        network: "none",
        access: "none",
      },
    ]);
    const levels = (target: PermissionMatrix.Place) =>
      Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
        PermissionMatrix.levelOn(caretaker, category, target),
      );
    const floorOnly = {
      console: "none",
      power: "read",
      data: "none",
      config: "none",
      network: "read",
      access: "none",
    };
    assert.deepStrictEqual(levels(onPaper), { ...floorOnly, data: "write" });
    assert.deepStrictEqual(levels(inGames), floorOnly, "the project of a server they hold");
    assert.deepStrictEqual(levels(inA), floorOnly, "the organisation of a server they hold");
    assert.deepStrictEqual(levels(onLobby), {
      console: "none",
      power: "none",
      data: "none",
      config: "none",
      network: "none",
      access: "none",
    });
    assert.deepStrictEqual(
      Arr.map([onPaper, inGames, inA, onLobby, inB], (target) =>
        PermissionMatrix.sees(caretaker, target),
      ),
      [true, true, true, false, false],
    );
  });

  it("gives the node admin every category's cap everywhere, as a person", () => {
    const levels = Record.map(PermissionMatrix.CATEGORIES, (_, category) =>
      PermissionMatrix.levelOn(NODE_ADMIN, category, inB),
    );
    assert.deepStrictEqual(levels, role(OWNER));
    assert.isTrue(PermissionMatrix.sees(NODE_ADMIN, onSite));
    assert.strictEqual(PermissionMatrix.organisationsSeen(person(NODE_ADMIN)), "all");
  });

  it("holds grant ceilings: nobody hands out a level they lack where it lands", () => {
    const operator = holding([inGames, OPERATOR]);
    const owner = holding([inGames, OWNER]);
    assert.isTrue(PermissionMatrix.coversRole(operator, role(VIEWER), inGames));
    assert.isTrue(PermissionMatrix.coversRole(operator, role(OPERATOR), onPaper));
    assert.isFalse(PermissionMatrix.coversRole(operator, role(OWNER), onPaper));
    assert.isFalse(PermissionMatrix.coversRole(operator, role(VIEWER), inWeb), "another project");
    assert.isFalse(
      PermissionMatrix.coversRole(owner, role(VIEWER), inA),
      "above where they hold it",
    );

    assert.isFalse(
      PermissionMatrix.canGrantRoleOnScope(operator, role(VIEWER), inGames),
      "covering a role is not enough without Access write",
    );
    assert.isTrue(PermissionMatrix.canGrantRoleOnScope(owner, role(OWNER), onPaper));
    assert.isFalse(PermissionMatrix.canGrantRoleOnScope(owner, role(VIEWER), inWeb));
  });

  it("rechecks every holder when a role is edited", () => {
    const owner = holding([inGames, OWNER]);
    const raised = { ...role(VIEWER), data: "full" } as const;
    assert.isTrue(
      PermissionMatrix.canEditRoleForAllHolders(owner, raised, [inGames, onPaper, onLobby]),
    );
    assert.isFalse(
      PermissionMatrix.canEditRoleForAllHolders(owner, raised, [onPaper, onSite]),
      "one holder sits where the editor holds nothing",
    );
    assert.isTrue(
      PermissionMatrix.canEditRoleForAllHolders(owner, raised, []),
      "nobody holds it yet",
    );

    const editing = { place: inA, handed: [{ place: onSite, levels: raised }] };
    const decision = PermissionMatrix.decide(
      person(holding([inA, OPERATOR])),
      "role.update",
      editing,
    );
    assert.strictEqual(decision.status, "deny");
    assert.strictEqual(decision.cause, "rights", "Access write on the organisation is missing too");
    const ceilingOnly = PermissionMatrix.decide(
      person(holding([inA, { ...role(OPERATOR), access: "write" }])),
      "role.update",
      editing,
    );
    assert.deepStrictEqual(ceilingOnly, {
      status: "deny",
      reason: "Missing rights.",
      missing: [{ kind: "level", category: "data", level: "full", scope: Access.unitScope(site) }],
      cause: "ceiling",
    });
  });

  it("allows or refuses a person, naming what is missing", () => {
    const operator = person(holding([inGames, OPERATOR]));
    assert.deepStrictEqual(PermissionMatrix.decide(operator, "power.restart", { place: onPaper }), {
      status: "allow",
      reason: null,
      missing: [],
      cause: null,
    });
    assert.deepStrictEqual(PermissionMatrix.decide(operator, "config.write", { place: onPaper }), {
      status: "deny",
      reason: "Missing rights.",
      missing: [
        { kind: "level", category: "config", level: "write", scope: Access.unitScope(paper) },
      ],
      cause: "rights",
    });
    assert.deepStrictEqual(
      PermissionMatrix.decide(operator, "org.read", { place: inB }),
      PermissionMatrix.NO_TARGET,
    );
    assert.strictEqual(statusOf(operator, "org.read", { place: inA }), "allow");
    assert.deepStrictEqual(
      PermissionMatrix.decide(operator, "org.setBudget", { place: inA }).missing,
      [{ kind: "nodeAdmin" }],
    );
    assert.strictEqual(statusOf(person(NODE_ADMIN), "org.setBudget", { place: inA }), "allow");
    assert.deepStrictEqual(PermissionMatrix.decide(operator, "power.restart", {}), {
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
      PermissionMatrix.decide(person(NODE_ADMIN), "power.restart", { place: inGames }).cause,
      "target",
      "a server's action lands on a server, never on its project",
    );
  });

  it("keeps node administration to node admins", () => {
    const owner = person(holding([inA, OWNER]));
    const nodeActions = [
      "node.settings.update",
      "node.health.read",
      "recipe.write",
      "org.create",
      "org.delete",
      "org.setBudget",
      "org.addPortRange",
      "org.releasePortRange",
      "org.setPortRanges",
    ] as const;
    assert.deepStrictEqual(
      Arr.map(nodeActions, (action) => statusOf(owner, action, { place: inA })),
      Arr.map(nodeActions, () => "deny"),
    );
    assert.deepStrictEqual(
      Arr.map(nodeActions, (action) => statusOf(person(NODE_ADMIN), action, { place: inA })),
      Arr.map(nodeActions, () => "allow"),
    );
  });

  it("checks scoped full actions on the project, not on the server", () => {
    const serverOwner = person(holding([onPaper, OWNER]));
    const projectOwner = person(holding([inGames, OWNER]));
    const deletes = (subject: PermissionMatrix.Subject) =>
      PermissionMatrix.decide(subject, "unit.delete", { place: onPaper });
    assert.deepStrictEqual(deletes(serverOwner).missing, [
      { kind: "level", category: "config", level: "write", scope: Access.projectScope(games) },
    ]);
    assert.strictEqual(deletes(projectOwner).status, "allow");

    const dataFull = { ...role(VIEWER), data: "full" } as const;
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
      PermissionMatrix.decide(
        person(holding([inGames, dataFull], [onPaper, OPERATOR])),
        "volume.restore",
        volume,
      ).missing,
      [{ kind: "level", category: "power", level: "write", scope: Access.unitScope(lobby) }],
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
    const dataOnly = { ...role(VIEWER), data: "write" } as const;
    const powerOnly = { ...role(VIEWER), power: "write" } as const;
    const saves = (levels: Access.Levels) =>
      PermissionMatrix.decide(person(holding([onPaper, levels])), "files.saveAndRestart", {
        place: onPaper,
      });
    assert.deepStrictEqual(saves(dataOnly).missing, [
      { kind: "level", category: "power", level: "write", scope: Access.unitScope(paper) },
    ]);
    assert.deepStrictEqual(saves(powerOnly).missing, [
      { kind: "level", category: "data", level: "write", scope: Access.unitScope(paper) },
    ]);
    assert.strictEqual(saves(role(OPERATOR)).status, "allow");
    assert.strictEqual(
      statusOf(person(holding([onPaper, dataOnly])), "files.write", { place: onPaper }),
      "allow",
    );
  });

  it("reveals a secret to a person with Configuration write, and never to a token", () => {
    const reveals = (subject: PermissionMatrix.Subject) =>
      PermissionMatrix.decide(subject, "secret.reveal", { place: onPaper });
    assert.strictEqual(reveals(person(holding([inGames, OWNER]))).status, "allow");
    assert.deepStrictEqual(reveals(person(holding([inGames, OPERATOR]))).missing, [
      { kind: "level", category: "config", level: "write", scope: Access.unitScope(paper) },
    ]);
    assert.strictEqual(reveals(person(holding([inGames, VIEWER]))).status, "deny");
    const agent = reveals(token(holding([inA, OWNER]), holding([inA, OWNER])));
    assert.strictEqual(agent.status, "deny", "never ask: no approval lets a token read one");
    assert.deepStrictEqual(agent.missing, [{ kind: "person" }]);
  });

  it("lets a token act inside its grants, ask within its owner's, and refuses it beyond", () => {
    const owner = holding([inA, OWNER]);
    const agent = token(holding([inGames, OPERATOR]), owner);
    assert.strictEqual(statusOf(agent, "power.restart", { place: onPaper }), "allow");
    assert.deepStrictEqual(PermissionMatrix.decide(agent, "unit.delete", { place: onPaper }), {
      status: "ask",
      reason: "This action needs the token owner's approval.",
      missing: [
        { kind: "level", category: "config", level: "write", scope: Access.projectScope(games) },
      ],
      cause: "rights",
    });
    assert.deepStrictEqual(
      PermissionMatrix.decide(agent, "power.restart", { place: onSite }),
      PermissionMatrix.NO_TARGET,
      "its owner holds the site, its own grants reach nothing of it",
    );
    assert.deepStrictEqual(
      PermissionMatrix.decide(agent, "power.restart", { place: onFar }),
      PermissionMatrix.NO_TARGET,
    );
    const reader = token(holding([inA, VIEWER]), owner);
    assert.strictEqual(
      statusOf(reader, "power.restart", { place: onSite }),
      "ask",
      "a grant that only reads still reaches, so it may ask",
    );
    assert.strictEqual(
      statusOf(token(holding([onPaper, VIEWER]), owner), "unit.create", { place: inGames }),
      "ask",
      "a grant inside the project reaches it",
    );

    const outgrown = token(holding([inGames, OWNER]), holding([inGames, VIEWER]));
    assert.strictEqual(
      statusOf(outgrown, "power.restart", { place: onPaper }),
      "deny",
      "a token never acts above its owner, whatever its grants still say",
    );
    assert.deepStrictEqual(PermissionMatrix.organisationsSeen(agent), new Set([orgA]));
    assert.deepStrictEqual(
      PermissionMatrix.organisationsSeen(
        token(holding([inA, VIEWER], [inB, VIEWER]), holding([inB, VIEWER])),
      ),
      new Set([orgB]),
    );
  });

  it("lets a node admin's token ask for node health, and nobody else's", () => {
    const asks = PermissionMatrix.decide(
      token(holding([inA, VIEWER]), NODE_ADMIN),
      "node.health.read",
      {},
    );
    assert.deepStrictEqual(asks, {
      status: "ask",
      reason: "This action needs the token owner's approval.",
      missing: [{ kind: "nodeAdmin" }],
      cause: "rights",
    });
    assert.deepStrictEqual(
      PermissionMatrix.decide(
        token(holding([inA, OWNER]), holding([inA, OWNER])),
        "node.health.read",
        {},
      ).reason,
      "Sign in as a person to do this.",
    );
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
      Arr.map(customWork, (action) => PermissionMatrix.decide(host, action, onProject).missing),
      Arr.map(customWork, (): ReadonlyArray<Access.MissingRight> => [
        { kind: "level", category: "config", level: "full", scope: Access.projectScope(games) },
      ]),
    );
    assert.deepStrictEqual(
      Arr.map(customWork, (action) => statusOf(owner, action, onProject)),
      ["allow", "allow", "allow"],
    );
    const deletes = (subject: PermissionMatrix.Subject, customUnit: boolean) =>
      PermissionMatrix.decide(subject, "unit.delete", { place: onPaper, customUnit });
    assert.strictEqual(deletes(host, false).status, "allow", "a recipe server");
    assert.deepStrictEqual(deletes(host, true).missing, [
      { kind: "level", category: "config", level: "full", scope: Access.projectScope(games) },
    ]);
    assert.strictEqual(deletes(owner, true).status, "allow");
  });

  it("refuses custom workloads to everyone where only recipes run, but not deleting them", () => {
    const only = { place: inGames, recipesOnly: true };
    const refused: PermissionMatrix.Decision = {
      status: "deny",
      reason: "This organisation only runs recipes.",
      missing: [],
      cause: "rights",
    };
    for (const subject of [person(holding([inA, OWNER])), person(NODE_ADMIN)]) {
      assert.deepStrictEqual(PermissionMatrix.decide(subject, "unit.custom", only), refused);
      assert.deepStrictEqual(PermissionMatrix.decide(subject, "build.create", only), refused);
      assert.strictEqual(statusOf(subject, "unit.create", only), "allow");
      assert.strictEqual(
        statusOf(subject, "unit.delete", { place: onPaper, recipesOnly: true, customUnit: true }),
        "allow",
      );
    }
    assert.isTrue(PermissionMatrix.bindsRecipePolicy("unit.custom"));
    assert.isFalse(PermissionMatrix.bindsRecipePolicy("unit.delete"));
  });

  it("never lets the node admin switch flow into a token", () => {
    const agent = token(holding([inA, OWNER]), NODE_ADMIN);
    assert.deepStrictEqual(PermissionMatrix.decide(agent, "org.setBudget", { place: inA }), {
      status: "deny",
      reason: "Sign in as a person to do this.",
      missing: [{ kind: "nodeAdmin" }],
      cause: "rights",
    });
    assert.strictEqual(statusOf(agent, "recipe.write", {}), "deny");
    assert.deepStrictEqual(
      PermissionMatrix.decide(agent, "power.restart", { place: onFar }),
      PermissionMatrix.NO_TARGET,
      "its owner reaches everywhere, the token only where it was granted",
    );
    assert.strictEqual(
      statusOf(token(holding([inB, VIEWER]), NODE_ADMIN), "power.restart", { place: onFar }),
      "ask",
      "within its grants the matrix lets it ask for what its owner may do",
    );
    assert.strictEqual(statusOf(agent, "power.restart", { place: onPaper }), "allow");
    assert.deepStrictEqual(PermissionMatrix.organisationsSeen(agent), new Set([orgA]));
  });

  it("keeps a token from minting above its own grants and from answering requests", () => {
    const owner = holding([inA, OWNER]);
    const agent = token(holding([inGames, OPERATOR]), owner);
    const minting = (levels: Access.Levels | undefined, place: PermissionMatrix.Place) =>
      PermissionMatrix.decide(agent, "token.mint", { handed: [{ place, levels: role(levels) }] });
    assert.strictEqual(minting(OPERATOR, onPaper).status, "allow");
    assert.deepStrictEqual(
      [minting(OWNER, onPaper).status, minting(OWNER, onPaper).cause],
      ["deny", "ceiling"],
      "within its owner's rights, yet it does not ask",
    );
    assert.strictEqual(minting(VIEWER, inWeb).status, "deny");
    assert.strictEqual(
      statusOf(person(owner), "token.mint", { handed: [{ place: inA, levels: role(OWNER) }] }),
      "allow",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, OPERATOR])), "token.mint", {
        handed: [{ place: onPaper, levels: role(OWNER) }],
      }),
      "deny",
    );
    assert.deepStrictEqual(
      PermissionMatrix.decide(person(holding([inB, OWNER])), "token.mint", {
        handed: [{ place: inA, levels: role(VIEWER) }],
      }),
      PermissionMatrix.NO_TARGET,
      "a place handed out on that the minter cannot see does not exist for them",
    );
    assert.deepStrictEqual(minting(VIEWER, inB), PermissionMatrix.NO_TARGET, "nor for its owner");

    const personOnly = [
      "request.decide",
      "request.list",
      "token.list",
      "token.update",
      "token.revoke",
      "session.revoke",
      "invite.accept",
    ] as const;
    assert.deepStrictEqual(
      Arr.map(personOnly, (action) => PermissionMatrix.decide(agent, action, {})),
      Arr.map(personOnly, (): PermissionMatrix.Decision => ({
        status: "deny",
        reason: "Sign in as a person to do this.",
        missing: [{ kind: "person" }],
        cause: "rights",
      })),
    );
    assert.deepStrictEqual(
      Arr.map(personOnly, (action) => statusOf(person(holding()), action, {})),
      Arr.map(personOnly, () => "allow"),
    );
  });

  it("checks a move on both ends and a grant where it lands", () => {
    const mover = person(holding([inGames, OWNER]));
    const moving = (to: PermissionMatrix.Place) =>
      PermissionMatrix.decide(mover, "member.update", {
        place: to,
        origin: onPaper,
        handed: [{ place: to, levels: role(OPERATOR) }],
      });
    assert.strictEqual(moving(onLobby).status, "allow");
    assert.strictEqual(moving(inGames).status, "allow");
    assert.strictEqual(moving(inWeb).status, "deny", "no Access write where the member lands");
    assert.strictEqual(
      PermissionMatrix.decide(mover, "member.update", {
        place: onPaper,
        origin: onSite,
        handed: [{ place: onPaper, levels: role(VIEWER) }],
      }).status,
      "deny",
      "no Access write where the member leaves",
    );

    const inviter = person(holding([inGames, { ...role(OPERATOR), access: "write" }]));
    const granting = (levels: Access.Levels | undefined) =>
      PermissionMatrix.decide(inviter, "member.grant", {
        place: onPaper,
        handed: [{ place: onPaper, levels: role(levels) }],
      });
    assert.strictEqual(granting(OPERATOR).status, "allow");
    assert.deepStrictEqual([granting(OWNER).status, granting(OWNER).cause], ["deny", "ceiling"]);
  });
});
