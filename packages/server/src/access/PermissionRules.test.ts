import { Access, Ids, Permissions } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as FastCheck from "fast-check";

import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place, projectOf, scopeOf } from "./ResolvedScopes.ts";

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

const onSite: Place = {
  kind: "unit",
  org,
  project: web,
  unit: Ids.UnitId.make(`unt_${suffix(3)}`),
};

const ACTIONS = Access.Action.literals;

/** A call on a server, moving from another project, on a volume another server mounts. */
const FACTS = { place: onPaper, origin: inWeb, mounters: [onLobby] };

const WHERE = new Map<string, string>([
  [scopeOf(onPaper), "target"],
  [scopeOf(inGames), "project"],
  [scopeOf(inA), "org"],
  [scopeOf(inWeb), "origin"],
  [scopeOf(onLobby), "mounters"],
  [scopeOf(NODE), "node"],
]);

/**
 * What every action takes, where, by one permission. Frozen: a change here changes who may do
 * what, and is made on purpose.
 */
const TOOK: { readonly [A in Access.Action]: ReadonlyArray<string> } = {
  "node.settings.update": ["node = node.settings"],
  "node.health.read": ["node = node.read"],
  "node.operations.read": ["node = node.read"],
  "node.alerts.update": ["node = node.settings"],
  "recipe.write": ["node = node.recipes"],
  "org.create": ["node = node.orgs"],
  "org.read": ["member"],
  "org.update": ["org = org.manage"],
  "org.delete": ["node = node.orgs.delete"],
  "org.setBudget": ["node = node.orgs"],
  "org.addPortRange": ["node = node.orgs"],
  "org.releasePortRange": ["node = node.orgs"],
  "org.setPortRanges": ["node = node.orgs"],
  "org.setRecipePolicy": ["node = node.orgs"],
  "org.setDomainVerification": ["node = node.settings"],
  "role.list": ["org = members.read"],
  "role.create": ["org = roles.manage"],
  "role.update": ["org = roles.manage"],
  "role.delete": ["org = roles.manage"],
  "member.list": ["target = members.read"],
  "member.grant": ["target = members.manage"],
  "member.update": ["target = members.manage", "origin = members.manage"],
  "member.remove": ["target = members.manage"],
  "invite.list": ["target = members.read"],
  "invite.create": ["target = members.manage"],
  "invite.withdraw": ["target = members.manage"],
  "invite.remove": ["target = members.manage"],
  "invite.accept": ["person"],
  "session.revoke": ["person"],
  "pin.update": ["person"],
  "token.list": ["person"],
  "token.mint": ["person"],
  "token.update": ["person"],
  "token.revoke": ["person"],
  "share.list": ["member"],
  "share.create": ["target = shares.manage"],
  "share.revoke": ["target = shares.manage"],
  "project.create": ["org = projects.manage"],
  "project.update": ["target = settings.write"],
  "project.delete": ["org = projects.manage"],
  "unit.create": ["project = servers.create"],
  "unit.custom": ["project = servers.custom"],
  "unit.update": ["target = settings.write"],
  "unit.resize": ["target = servers.resize"],
  "unit.delete": ["target = servers.delete"],
  "unit.forward": ["target = network.forward"],
  "volume.create": ["project = volumes.manage"],
  "volume.read": ["target or mounters = settings.read"],
  "volume.update": ["target or mounters = volumes.manage"],
  "volume.setBackupPolicy": ["target or mounters = backups.manage"],
  "volume.delete": ["project = volumes.delete"],
  "volume.acceptDirectory": ["node = node.settings"],
  "volume.restore": ["target or mounters = backups.manage", "mounters = power.control"],
  "backup.list": ["target or mounters = files.read"],
  "backup.create": ["target or mounters = files.write"],
  "backup.delete": ["target or mounters = backups.manage"],
  "backup.download": ["target or mounters = files.read"],
  "backupPolicy.update": ["org = org.manage"],
  "backupPolicy.delete": ["org = org.manage"],
  "build.list": ["target = settings.read"],
  "build.create": ["project = servers.custom"],
  "build.cancel": ["project = servers.custom"],
  "console.read": ["target = console.read"],
  "console.write": ["target = console.send"],
  "console.exec": ["target = console.exec"],
  "power.read": ["target = status.read"],
  "power.start": ["target = power.control"],
  "power.stop": ["target = power.control"],
  "power.restart": ["target = power.control"],
  "power.update": ["target = power.update"],
  "power.startNew": ["project = power.control"],
  "alert.update": ["target = power.control"],
  "alert.updateOwn": ["person"],
  "files.read": ["target = files.read"],
  "files.write": ["target = files.write"],
  "files.remove": ["target = files.write"],
  "files.saveAndRestart": ["target = files.write", "target = power.control"],
  "config.read": ["target = settings.read"],
  "config.write": ["target = settings.write"],
  "secret.reveal": ["target = secrets.manage"],
  "secret.write": ["target = secrets.manage"],
  "network.read": ["target = status.read"],
  "network.write": ["target = network.manage"],
  "integration.write": ["org = org.manage"],
  "gateway.reconcile": ["node = node.settings"],
  "access.read": ["target = members.read"],
  "person.list": ["node = members.read"],
  "person.create": ["node = people.manage"],
  "person.update": ["node = people.manage"],
  "person.resetPassword": ["person", "node = people.impersonate"],
  "person.view": ["person", "node = people.impersonate"],
  "person.revokeSessions": ["node = people.manage"],
  "system.read": ["node = node.read"],
  "system.update": ["node = node.settings"],
  "system.builds.read": ["node = node.read"],
  "system.builds.update": ["node = node.recipes"],
  "systemBackup.create": ["node = node.settings"],
  "systemBackup.delete": ["node = node.settings"],
  "masterKey.manage": [
    "person",
    "node = node.settings",
    "node = people.impersonate",
    "node = secrets.manage",
  ],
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
  "invite.remove",
];

type Where = "target" | "project" | "mounters";

/**
 * What the actions a server's role now reaches took before it did: everything on the project or
 * on the target, never through the servers that mount a volume.
 */
const BEFORE = {
  "unit.delete": [["servers.delete", "project"]],
  "volume.update": [["volumes.manage", "project"]],
  "volume.setBackupPolicy": [["backups.manage", "project"]],
  "volume.restore": [
    ["backups.manage", "project"],
    ["power.control", "mounters"],
  ],
  "backup.list": [["files.read", "target"]],
  "backup.create": [["files.write", "target"]],
  "backup.delete": [["backups.manage", "target"]],
  "backup.download": [["files.read", "target"]],
} satisfies Readonly<
  Partial<Record<Access.Action, ReadonlyArray<readonly [Permissions.PermissionId, Where]>>>
>;

type Widened = keyof typeof BEFORE;
const WIDENED = Arr.filter(ACTIONS, (action): action is Widened => action in BEFORE);

const placesOf = (where: Where, facts: PermissionRules.Facts): ReadonlyArray<Place> => {
  if (where === "mounters") return facts.mounters ?? [];
  const project = facts.place === undefined ? undefined : projectOf(facts.place);
  if (where === "project") return project === undefined ? [] : [project];
  return facts.place === undefined ? [] : [facts.place];
};

/** Whether `holder` held all `action` took before, for a call `decide` finds a target for. */
const heldBefore = (
  holder: PermissionRules.Holder,
  action: Widened,
  facts: PermissionRules.Facts,
) => {
  const needs: ReadonlyArray<readonly [Permissions.PermissionId, Where]> = BEFORE[action];
  return Arr.every(needs, ([permission, where]) =>
    Arr.every(placesOf(where, facts), (place) => PermissionRules.holds(holder, permission, place)),
  );
};

const allowedBefore = (
  subject: PermissionRules.Subject,
  action: Widened,
  facts: PermissionRules.Facts,
) =>
  subject.kind === "person"
    ? heldBefore(subject.holder, action, facts)
    : heldBefore(subject.own, action, facts) && heldBefore(subject.owner, action, facts);

const PROJECT_OR_ABOVE: ReadonlyArray<Place> = [NODE, inA, inGames, inWeb];
const SERVERS: ReadonlyArray<Place> = [onPaper, onLobby, onSite];

const anyGrant = (places: ReadonlyArray<Place>): FastCheck.Arbitrary<PermissionRules.Grant> =>
  FastCheck.record({
    place: FastCheck.constantFrom(...places),
    permissions: FastCheck.subarray([...Permissions.PERMISSION_IDS]).map(
      (ids): ReadonlySet<Permissions.PermissionId> => Permissions.closed(ids),
    ),
  });

const anyHolder = (places: ReadonlyArray<Place>): FastCheck.Arbitrary<PermissionRules.Holder> =>
  FastCheck.record({ grants: FastCheck.array(anyGrant(places), { maxLength: 3 }) });

const anySubject = (places: ReadonlyArray<Place>): FastCheck.Arbitrary<PermissionRules.Subject> =>
  FastCheck.oneof(
    FastCheck.record({ kind: FastCheck.constant("person"), holder: anyHolder(places) }),
    FastCheck.record({
      kind: FastCheck.constant("token"),
      own: anyHolder(places),
      owner: anyHolder(places),
    }),
  );

/** A call on a project, or one of its servers, with any of its servers mounting the volume. */
const anyFacts: FastCheck.Arbitrary<PermissionRules.Facts> = FastCheck.record({
  place: FastCheck.constantFrom(inGames, onPaper, onLobby),
  mounters: FastCheck.subarray([onPaper, onLobby]),
});

describe("access/PermissionRules", () => {
  it("takes for every action one permission, where it takes it", () => {
    for (const action of ACTIONS) {
      const takes = Arr.map(PermissionRules.needsOf(action, FACTS) ?? [], (need) => {
        if (need.kind === "person") return "person";
        if (need.kind === "membership") return "member";
        const where = WHERE.get(scopeOf(need.place));
        const or = need.kind === "volume" ? " or mounters" : "";
        return `${where}${or} = ${need.permission}`;
      });
      assert.deepStrictEqual(takes, TOOK[action], action);
    }
  });

  it("takes nothing from anyone: every call allowed before is allowed still", () => {
    FastCheck.assert(
      FastCheck.property(
        anySubject([...PROJECT_OR_ABOVE, ...SERVERS]),
        FastCheck.constantFrom(...WIDENED),
        anyFacts,
        (subject, action, facts) => {
          const decision = PermissionRules.decide(subject, action, facts);
          if (decision.cause === "target" || !allowedBefore(subject, action, facts)) return;
          assert.strictEqual(decision.status, "allow", action);
        },
      ),
      { numRuns: 5000 },
    );
  });

  it("decides as before for whoever holds nothing below a project", () => {
    FastCheck.assert(
      FastCheck.property(
        anySubject(PROJECT_OR_ABOVE),
        FastCheck.constantFrom(...WIDENED),
        anyFacts,
        (subject, action, facts) => {
          const decision = PermissionRules.decide(subject, action, facts);
          if (decision.cause === "target") return;
          const before = allowedBefore(subject, action, facts);
          assert.strictEqual(decision.status, before ? "allow" : "deny", action);
          assert.notInclude(decision.reason ?? "", "Another server", action);
        },
      ),
      { numRuns: 5000 },
    );
  });

  it("takes access to the node itself to hand out a role there, and nothing else", () => {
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
        Arr.every(needs, (need) => need.kind === "permission" && need.permission === "node.access"),
        action,
      );
      assert.isAbove(needs.length, 0, action);
    }
  });

  it("names each permission the grants handed out lack once on its place, as first handed", () => {
    const one = (...ids: ReadonlyArray<Permissions.PermissionId>) => ({
      place: onPaper,
      permissions: Permissions.closed(ids),
    });
    // Sees the server and holds nothing on it but what everyone there does.
    const guest = {
      grants: [{ place: onPaper, permissions: new Set<Permissions.PermissionId>() }],
    };
    const decision = PermissionRules.decide({ kind: "person", holder: guest }, "token.mint", {
      handed: [one("settings.read"), one("console.send"), one("settings.read")],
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
          need.kind === "permission" || need.kind === "volume" ? [need.permission] : [],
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

  /**
   * Reads the rules alone: no rule asks a permission below the place the catalog lets it be granted
   * on, and the catalog offers none below where some rule asks it. It cannot see what a handler
   * refuses on its own, as deleting a volume that is still mounted, so a reach this passes may still
   * be one no call can use. The API tests walk the calls a server's roles reach to show they do.
   */
  it("reaches in the catalog the smallest place a rule asks each permission on", () => {
    const RANK = ["unit", "project", "org", "node"] as const;
    const calls: ReadonlyArray<PermissionRules.Facts> = [
      { place: onPaper, origin: onPaper },
      { place: inGames, origin: inGames, mounters: [onPaper] },
      { place: inA, origin: inA },
      { place: NODE, origin: NODE },
    ];
    const kindsOf = (need: PermissionRules.Need) => {
      if (need.kind === "volume")
        return [need.place.kind, ...Arr.map(need.mounters, (m) => m.kind)];
      return need.kind === "permission" ? [need.place.kind] : [];
    };
    for (const permission of Permissions.PERMISSIONS) {
      const kinds = Arr.flatMap(ACTIONS, (action) =>
        Arr.flatMap(calls, (facts) =>
          Arr.flatMap(PermissionRules.needsOf(action, facts) ?? [], (need) =>
            need.kind !== "membership" &&
            need.kind !== "person" &&
            need.permission === permission.id
              ? kindsOf(need)
              : [],
          ),
        ),
      );
      const smallest = Arr.findFirst(RANK, (kind) => Arr.contains(kinds, kind));
      assert.strictEqual(
        smallest._tag === "Some" ? smallest.value : "unit",
        permission.reach,
        permission.id,
      );
    }
  });
});
