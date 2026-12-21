import { Access, Ids } from "@alloco/contract";
import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as FastCheck from "fast-check";

import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place, scopeOf } from "./Places.ts";

const suffix = (index: number) => `${Str.repeat(25)("0")}${index}`;

const org = Ids.OrgId.make(`org_${suffix(1)}`);
const games = Ids.ProjectId.make(`prj_${suffix(1)}`);
const web = Ids.ProjectId.make(`prj_${suffix(2)}`);
const inA: Place = { kind: "org", org };
const inGames: Place = { kind: "project", org, project: games };
const inWeb: Place = { kind: "project", org, project: web };
const onPaper: Place = {
  kind: "unit",
  org,
  project: games,
  unit: Ids.UnitId.make(`unt_${suffix(1)}`),
};
const onLobby: Place = {
  kind: "unit",
  org,
  project: games,
  unit: Ids.UnitId.make(`unt_${suffix(2)}`),
};

const ACTIONS = Access.Action.literals;
const LEVELS = Access.Level.literals;

/** A call on a custom server, moving from another project, on a volume another server mounts. */
const FACTS = { place: onPaper, origin: inWeb, mounters: [onLobby], customUnit: true };

const WHERE = new Map<string, string>([
  [scopeOf(onPaper), "target"],
  [scopeOf(inGames), "project"],
  [scopeOf(inA), "org"],
  [scopeOf(inWeb), "origin"],
  [scopeOf(onLobby), "mounters"],
  [scopeOf(NODE), "node"],
]);

/**
 * What every action took when roles held levels, a category, a level and where, and the permission
 * that now stands for it. Frozen as the evaluator moved to permissions: stored roles are still
 * levels, so a change on the left changes who may do what today, and one on the right who may once
 * roles hold permissions.
 */
const TOOK: { readonly [A in Access.Action]: ReadonlyArray<string> } = {
  "node.settings.update": ["node full node = node.settings"],
  "node.health.read": ["node read node = node.read"],
  "node.operations.read": ["node read node = node.read"],
  "node.alerts.update": ["node write node = node.operate"],
  "recipe.write": ["node write node = node.recipes"],
  "org.create": ["node write node = node.orgs"],
  "org.read": ["member"],
  "org.update": ["config full org = org.manage"],
  "org.delete": ["node full node = node.orgs.delete"],
  "org.setBudget": ["node write node = node.orgs"],
  "org.addPortRange": ["node write node = node.orgs"],
  "org.releasePortRange": ["node write node = node.orgs"],
  "org.setPortRanges": ["node write node = node.orgs"],
  "org.setRecipePolicy": ["node write node = node.orgs"],
  "org.setDomainVerification": ["node full node = node.settings"],
  "role.list": ["access read org = members.read"],
  "role.create": ["access write org = roles.manage"],
  "role.update": ["access write org = roles.manage"],
  "role.delete": ["access write org = roles.manage"],
  "member.list": ["access read target = members.read"],
  "member.grant": ["access write target = members.manage"],
  "member.update": ["access write target = members.manage", "access write origin = members.manage"],
  "member.remove": ["access write target = members.manage"],
  "invite.list": ["access read target = members.read"],
  "invite.create": ["access write target = members.manage"],
  "invite.withdraw": ["access write target = members.manage"],
  "invite.accept": ["person"],
  "session.revoke": ["person"],
  "pin.update": ["person"],
  "token.list": ["person"],
  "token.mint": ["person"],
  "token.update": ["person"],
  "token.revoke": ["person"],
  "share.list": ["member"],
  "share.create": ["access write target = shares.manage"],
  "share.revoke": ["access write target = shares.manage"],
  "project.create": ["config full org = projects.manage"],
  "project.update": ["config write target = settings.write"],
  "project.delete": ["config full org = projects.manage"],
  "unit.create": ["config write project = servers.create"],
  "unit.custom": ["config full project = servers.custom"],
  "unit.update": ["config write target = settings.write"],
  "unit.delete": ["config write project = servers.delete", "config full project = servers.custom"],
  "unit.forward": ["network write target = network.forward"],
  "volume.create": ["config write project = volumes.manage"],
  "volume.update": ["config write project = volumes.manage"],
  "volume.setBackupPolicy": ["data full project = backups.manage"],
  "volume.delete": ["data full project = volumes.delete"],
  "volume.restore": ["data full project = backups.manage", "power write mounters = power.control"],
  "backup.list": ["data read target = files.read"],
  "backup.create": ["data write target = files.write"],
  "backup.delete": ["data full target = backups.manage"],
  "backup.download": ["data write target = files.write"],
  "backupPolicy.update": ["config full org = org.manage"],
  "backupPolicy.delete": ["config full org = org.manage"],
  "build.list": ["config read target = settings.read"],
  "build.create": ["config full project = servers.custom"],
  "build.cancel": ["config full project = servers.custom"],
  "console.read": ["console read target = console.read"],
  "console.write": ["console write target = console.send"],
  "console.exec": [
    "console write target = console.send",
    "data write target = files.write",
    "config write target = settings.write",
  ],
  "power.read": ["power read target = power.read"],
  "power.start": ["power write target = power.control"],
  "power.stop": ["power write target = power.control"],
  "power.restart": ["power write target = power.control"],
  "power.redeploy": ["power write target = power.update"],
  "power.update": ["power write target = power.update"],
  "power.startNew": ["power write project = power.control"],
  "alert.update": ["power write target = power.control"],
  "files.read": ["data read target = files.read"],
  "files.write": ["data write target = files.write"],
  "files.remove": ["data write target = files.write"],
  "files.saveAndRestart": ["data write target = files.write", "power write target = power.control"],
  "config.read": ["config read target = settings.read"],
  "config.write": ["config write target = settings.write"],
  "secret.reveal": ["config write target = settings.write"],
  "network.read": ["network read target = network.read"],
  "network.write": ["network write target = network.manage"],
  "gateway.reconcile": ["node write node = node.operate"],
  "access.read": ["access read target = members.read"],
  "person.list": ["access read node = people.read"],
  "person.create": ["access write node = people.manage"],
  "person.update": ["access write node = people.manage"],
  "person.resetPassword": ["person", "access full node = people.impersonate"],
  "person.view": ["person", "access full node = people.impersonate"],
  "person.revokeSessions": ["access write node = people.manage"],
  "system.read": ["node read node = node.read"],
  "system.update": ["node full node = node.settings"],
  "system.builds.read": ["node read node = node.read"],
  "system.builds.update": ["node write node = node.recipes"],
  "systemBackup.create": ["node full node = node.settings"],
  "systemBackup.delete": ["node full node = node.settings"],
};

/** Handing out a role on the node, or taking one back, takes more than it does in an organisation. */
const GRANTS_ON_NODE: ReadonlyArray<Access.Action> = [
  "role.create",
  "role.update",
  "role.delete",
  "member.grant",
  "member.update",
  "member.remove",
  "invite.create",
  "invite.withdraw",
];

const anyLevel = FastCheck.constantFrom(...LEVELS);
const anyLevels: FastCheck.Arbitrary<Access.Levels> = FastCheck.record({
  console: anyLevel,
  power: anyLevel,
  data: anyLevel,
  config: anyLevel,
  network: anyLevel,
  access: anyLevel,
  node: anyLevel,
});

/** The levels `held` comes back to: in each category, the highest whose permissions it all holds. */
const levelsBack = (held: ReadonlySet<Permissions.PermissionId>): Access.Levels => {
  const holds = (id: Permissions.PermissionId) => held.has(id) || Permissions.FLOOR.includes(id);
  const back = (category: Access.Category) =>
    Arr.reduce(LEVELS, "none" satisfies Access.Level, (most: Access.Level, level) => {
      const own = Arr.filter(Permissions.PERMISSION_IDS, (id) => {
        const [was, at] = PermissionMatrix.WAS[id];
        return was === category && at === level;
      });
      return own.length > 0 && Arr.every(own, holds) ? level : most;
    });
  return {
    console: back("console"),
    power: back("power"),
    data: back("data"),
    config: back("config"),
    network: back("network"),
    access: back("access"),
    node: back("node"),
  };
};

describe("access/PermissionRules", () => {
  it("takes for every action the level it took, where it took it, by one permission", () => {
    for (const action of ACTIONS) {
      const takes = Arr.map(PermissionRules.needsOf(action, FACTS) ?? [], (need) => {
        if (need.kind === "person") return "person";
        if (need.kind === "membership") return "member";
        const was = Arr.join(PermissionMatrix.WAS[need.permission], " ");
        return `${was} ${WHERE.get(scopeOf(need.place))} = ${need.permission}`;
      });
      assert.deepStrictEqual(takes, TOOK[action], action);
    }
  });

  it("takes access to the node itself to hand out a role there, and full Access as it did", () => {
    const onNode = { place: NODE, origin: NODE };
    const granting = Arr.filter(ACTIONS, (action) =>
      Arr.some(
        PermissionRules.needsOf(action, onNode) ?? [],
        (need) => need.kind === "permission" && need.permission === "node.access",
      ),
    );
    assert.deepStrictEqual(granting, GRANTS_ON_NODE);
    for (const action of GRANTS_ON_NODE) {
      const needs = PermissionRules.needsOf(action, onNode) ?? [];
      assert.isTrue(
        Arr.every(
          needs,
          (need) =>
            need.kind === "permission" && PermissionMatrix.WAS[need.permission][1] === "full",
        ),
        action,
      );
      assert.isAbove(needs.length, 0, action);
    }
  });

  it("names each permission the grants handed out lack once on its place, as first handed", () => {
    const one = (category: Access.Category, level: Access.Level) => ({
      place: onPaper,
      permissions: PermissionMatrix.permissionsOf({
        ...PermissionMatrix.NO_LEVELS,
        [category]: level,
      }),
    });
    // Sees the server and holds nothing on it but what everyone there does.
    const guest = {
      grants: [{ place: onPaper, permissions: new Set<Permissions.PermissionId>() }],
    };
    const decision = PermissionRules.decide({ kind: "person", holder: guest }, "token.mint", {
      handed: [one("config", "read"), one("console", "write"), one("config", "read")],
    });
    assert.strictEqual(decision.cause, "ceiling");
    assert.deepStrictEqual(
      Arr.map(decision.missing, (right) =>
        right.kind === "permission" ? right.permission : right.kind,
      ),
      ["settings.read", "console.read", "console.send"],
    );
  });

  it("names only permissions in the catalog, and leaves none unused", () => {
    const used = Arr.flatMap(ACTIONS, (action) =>
      // Handing out a role on the node takes a permission of its own there.
      Arr.flatMap([onPaper, NODE], (place) =>
        Arr.flatMap(PermissionRules.needsOf(action, { ...FACTS, place }) ?? [], (need) =>
          need.kind === "permission" ? [need.permission] : [],
        ),
      ),
    );
    assert.deepStrictEqual(Permissions.sorted(used), Permissions.PERMISSION_IDS);
  });

  it("holds a node permission to the node, and nothing else to it", () => {
    for (const permission of Permissions.PERMISSIONS) {
      // Members of the node are read with the same permission as an organisation's.
      if (permission.id === "members.read") continue;
      const places = Arr.flatMap(ACTIONS, (action) =>
        Arr.flatMap([NODE, onPaper], (place) =>
          Arr.flatMap(PermissionRules.needsOf(action, { place, origin: place }) ?? [], (need) =>
            need.kind === "permission" && need.permission === permission.id
              ? [need.place.kind]
              : [],
          ),
        ),
      );
      const onNodeOnly = places.length > 0 && Arr.every(places, (kind) => kind === "node");
      assert.strictEqual(permission.reach === "node", onNodeOnly, permission.id);
    }
  });

  it("gives every level a permission, so sets order as levels did", () => {
    for (const [category, { cap }] of Object.entries(PermissionMatrix.CATEGORIES)) {
      for (const level of LEVELS) {
        const within =
          level !== "none" && PermissionMatrix.rank(level) <= PermissionMatrix.rank(cap);
        const own = Arr.filter(Permissions.PERMISSION_IDS, (id) => {
          const [was, at] = PermissionMatrix.WAS[id];
          return was === category && at === level;
        });
        assert.strictEqual(own.length > 0, within, `${category} ${level}`);
      }
    }
  });

  it("keeps as the floor exactly what the levels floored", () => {
    const floored = Arr.flatMap(
      Object.entries(PermissionMatrix.CATEGORIES),
      ([category, { floor }]) => (floor === "none" ? [] : [`${category} ${floor}`]),
    );
    assert.deepStrictEqual(
      Arr.map(Permissions.FLOOR, (id) => Arr.join(PermissionMatrix.WAS[id], " ")),
      floored,
    );
  });

  it("turns any levels into a set that holds all it includes, and reads back as the levels", () => {
    FastCheck.assert(
      FastCheck.property(anyLevels, (levels) => {
        const held = PermissionMatrix.permissionsOf(levels);
        assert.deepStrictEqual(
          Permissions.sorted(Permissions.closed(held)),
          Permissions.sorted(held),
        );
        assert.deepStrictEqual(levelsBack(held), PermissionMatrix.clampLevels(levels));
      }),
    );
  });

  it("spells each built-in role as the set its levels come to", () => {
    for (const role of BuiltInRoles.ALL_ROLES) {
      const held = PermissionMatrix.permissionsOf(role.levels);
      const inTenant = role.levels.node === "none" && role.levels.access !== "full";
      assert.deepStrictEqual(
        role.permissions,
        Permissions.sorted(inTenant ? Permissions.closedInTenant(held) : held),
        role.name,
      );
    }
  });
});
