/**
 * The standing proof of who may do what: each holder here holds the built-in roles' permissions,
 * or a set spelled out, as the loader hands them to `PermissionRules`.
 */
import { Access, Ids } from "@alloco/contract";
import { BuiltInRoles, Permissions, Places } from "@alloco/contract/pure";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as PermissionRules from "./PermissionRules.ts";
import { covers, NODE, type Place, scopeOf, touches } from "./Places.ts";

type Permission = Permissions.PermissionId;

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

const inA: Place = { kind: "org", org: orgA };
const inB: Place = { kind: "org", org: orgB };
const inGames: Place = { kind: "project", org: orgA, project: games };
const inWeb: Place = { kind: "project", org: orgA, project: web };
const onPaper: Place = { kind: "unit", org: orgA, project: games, unit: paper };
const onLobby: Place = { kind: "unit", org: orgA, project: games, unit: lobby };
const onSite: Place = { kind: "unit", org: orgA, project: web, unit: site };
const onFar: Place = { kind: "unit", org: orgB, project: elsewhere, unit: far };

/** What a set of permissions is held as: each with all it includes. */
type Held = ReadonlyArray<Permission>;

const builtIn = (id: Ids.RoleId): Held => {
  const found = Arr.findFirst(BuiltInRoles.ALL_ROLES, (role) => role.id === id);
  assert.isTrue(found._tag === "Some", id);
  return found._tag === "Some" ? found.value.permissions : [];
};

const OWNER = builtIn(Access.OWNER_ROLE_ID);
const HOST = builtIn(Access.HOST_ROLE_ID);
const MAINTAINER = builtIn(Access.MAINTAINER_ROLE_ID);
const OPERATOR = builtIn(Access.OPERATOR_ROLE_ID);
const VIEWER = builtIn(Access.VIEWER_ROLE_ID);
const NODE_ADMIN = builtIn(Access.NODE_ADMIN_ROLE_ID);
const NODE_OPERATOR = builtIn(Access.NODE_OPERATOR_ROLE_ID);
const NODE_VIEWER = builtIn(Access.NODE_VIEWER_ROLE_ID);

/** Everything of the node itself but its accounts and its access. */
const NODE_ALL: Held = [
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.settings",
];

/** Managing members, roles and shares everywhere, and the node's accounts: nothing above. */
const ACCESS_ON_NODE: Held = ["members.manage", "roles.manage", "shares.manage", "people.manage"];

/** Every permission of servers, settings and volumes. */
const SETTINGS_ALL: Held = [
  "volumes.manage",
  "settings.write",
  "secrets.manage",
  "org.manage",
  "servers.create",
  "servers.custom",
  "servers.delete",
  "projects.manage",
];

/** `held` on `place`, as the loader turns a role held there. */
const grant = (place: Place, held: Held): PermissionRules.Grant => ({
  place,
  permissions: Permissions.closed(held),
});

const holding = (...grants: ReadonlyArray<readonly [Place, Held]>): PermissionRules.Holder => ({
  grants: Arr.map(grants, ([place, held]) => grant(place, held)),
});

/** All `held` comes to on a place it is held on: the floor too. */
const withFloor = (held: Held): ReadonlyArray<Permission> =>
  Permissions.sorted([...Permissions.FLOOR, ...Permissions.closed(held)]);

/**
 * `withFloor` as far as it does anything on `place`: inside an organisation nothing of the node, on
 * a server no creating servers or projects.
 */
const heldThere = (held: Held, place: Place): ReadonlyArray<Permission> =>
  Arr.filter(withFloor(held), (id) => Places.reaches(id, place.kind));

const ADMIN = holding([NODE, NODE_ADMIN]);
/** Manages the node's people and nothing else. */
const PEOPLE = holding([NODE, [...ACCESS_ON_NODE, "people.impersonate", "node.access"]]);

const person = (holder: PermissionRules.Holder): PermissionRules.Subject => ({
  kind: "person",
  holder,
});

const token = (
  own: PermissionRules.Holder,
  owner: PermissionRules.Holder,
): PermissionRules.Subject => ({ kind: "token", own, owner });

const decide = PermissionRules.decide;

const statusOf = (
  subject: PermissionRules.Subject,
  action: Access.Action,
  facts: PermissionRules.Facts,
) => decide(subject, action, facts).status;

const lacks = (permission: Permission, place: Place): Access.MissingRight => ({
  kind: "permission",
  permission,
  scope: scopeOf(place),
});

const ALLOW: PermissionRules.Decision = {
  status: "allow",
  reason: null,
  missing: [],
  cause: null,
};

const PERSON_ONLY: PermissionRules.Decision = {
  status: "deny",
  reason: "Sign in as a person to do this.",
  missing: [{ kind: "person" }],
  cause: "rights",
};

const beyondOwner = (missing: ReadonlyArray<Access.MissingRight>): PermissionRules.Decision => ({
  status: "deny",
  reason: "The token's owner lacks the rights for this.",
  missing,
  cause: "rights",
});

const beyondToken = (
  missing: ReadonlyArray<{
    readonly kind: "permission";
    readonly permission: Permission;
    readonly scope: Access.Scope;
  }>,
): PermissionRules.Decision => ({
  status: "deny",
  reason: "The token lacks the rights for this. Its owner can add them.",
  missing,
  cause: "rights",
  extend: Arr.map(missing, ({ permission, scope }) => ({ permission, scope })),
});

const byString = Arr.sort(Order.String);

/** Leaving the recipe sandbox, what cannot be undone, and running the node: the weightiest. */
const WEIGHTIEST: Held = [
  "backups.manage",
  "volumes.delete",
  "servers.custom",
  "projects.manage",
  "org.manage",
  "node.orgs.delete",
  "node.settings",
  "people.impersonate",
  "node.access",
];

const canGrantRoleOnScope = (holder: PermissionRules.Holder, held: Held, place: Place) =>
  PermissionRules.canGrantRoleOnScope(holder, Permissions.closed(held), place);

describe("access/PermissionRules cases", () => {
  it("spells every built-in role in full, the organisation's holding nothing of the node", () => {
    assert.deepStrictEqual(
      NODE_ADMIN,
      Permissions.sorted(Permissions.closed(Permissions.PERMISSION_IDS)),
    );
    for (const role of BuiltInRoles.ALL_ROLES) {
      assert.deepStrictEqual(
        role.permissions,
        Permissions.sorted(Permissions.closed(role.permissions)),
        `${role.name} holds all it includes, in catalog order, and never the floor`,
      );
    }
    assert.deepStrictEqual(
      Arr.map([OWNER, HOST, MAINTAINER, OPERATOR, VIEWER], (held) =>
        Arr.filter(held, (id) => Permissions.NODE_ONLY.has(id)),
      ),
      [[], [], [], [], []],
    );
  });

  it("keeps the weightiest permissions to what leaves the recipe sandbox, cannot be undone, or runs the node", () => {
    const weighty = Arr.flatMap(Access.Action.literals, (action) =>
      Arr.filterMap(PermissionRules.needsOf(action, { place: onPaper }) ?? [], (need) =>
        need.kind === "permission" && Arr.contains(WEIGHTIEST, need.permission)
          ? Result.succeed(`${need.permission}:${action}`)
          : Result.failVoid,
      ),
    );
    assert.deepStrictEqual(byString(weighty), [
      "backups.manage:backup.delete",
      "backups.manage:volume.restore",
      "backups.manage:volume.setBackupPolicy",
      "node.orgs.delete:org.delete",
      "node.settings:gateway.reconcile",
      "node.settings:node.alerts.update",
      "node.settings:node.settings.update",
      "node.settings:org.setDomainVerification",
      "node.settings:system.update",
      "node.settings:systemBackup.create",
      "node.settings:systemBackup.delete",
      "org.manage:backupPolicy.delete",
      "org.manage:backupPolicy.update",
      "org.manage:integration.write",
      "org.manage:org.update",
      "people.impersonate:person.resetPassword",
      "people.impersonate:person.view",
      "projects.manage:project.create",
      "projects.manage:project.delete",
      "servers.custom:build.cancel",
      "servers.custom:build.create",
      "servers.custom:unit.custom",
      "volumes.delete:volume.delete",
    ]);
    const operator = person(holding([inGames, OPERATOR]));
    assert.deepStrictEqual(
      [
        statusOf(operator, "power.update", { place: onPaper }),
        statusOf(operator, "backup.download", { place: onPaper }),
      ],
      ["allow", "allow"],
      "updating takes a safety backup first, and viewing files already reads every file",
    );
  });

  it("lets the node cover everything, and nothing but the node cover the node", () => {
    const places = [NODE, inA, inGames, onPaper, onLobby, inWeb, inB];
    const matrix = (relation: (held: Place, target: Place) => boolean) =>
      Arr.map([NODE, inA, inGames, onPaper], (held) =>
        Arr.join(
          Arr.map(places, (target) => (relation(held, target) ? "x" : ".")),
          "",
        ),
      );
    assert.deepStrictEqual(matrix(covers), ["xxxxxxx", ".xxxxx.", "..xxx..", "...x..."]);
    assert.deepStrictEqual(matrix(touches), ["xxxxxxx", "xxxxxx.", "xxxxx..", "xxxx..."]);
    assert.deepStrictEqual(Arr.map([NODE, inA, inGames, onPaper], scopeOf), [
      Access.NODE_SCOPE,
      Access.orgScope(orgA),
      Access.projectScope(games),
      Access.unitScope(paper),
    ]);
  });

  it("holds what each covering grant holds, and inherits down the tree", () => {
    const holder = holding([inA, VIEWER], [inGames, OPERATOR], [onPaper, OWNER]);
    const held = (target: Place) => PermissionRules.heldOn(holder, target);
    assert.deepStrictEqual(held(onPaper), heldThere(OWNER, onPaper));
    assert.deepStrictEqual(held(onLobby), heldThere(OPERATOR, onLobby));
    assert.deepStrictEqual(held(inGames), heldThere(OPERATOR, inGames));
    assert.deepStrictEqual(held(onSite), heldThere(VIEWER, onSite));
    assert.deepStrictEqual(held(inA), heldThere(VIEWER, inA));
    assert.deepStrictEqual(held(NODE), [], "nothing inside covers it");
    const settings = Arr.filter([...Permissions.closed(SETTINGS_ALL)], (id) =>
      Places.reaches(id, "unit"),
    );
    assert.isTrue(Arr.every(settings, (id) => PermissionRules.holds(holder, id, onPaper)));
    assert.isFalse(Arr.every(settings, (id) => PermissionRules.holds(holder, id, onLobby)));
    assert.isFalse(
      PermissionRules.holds(holder, "projects.manage", onPaper),
      "a grant on a server holds nothing of creating projects",
    );
  });

  it("gives the floor to whoever sees a place inside, never on the node", () => {
    const caretaker = holding([onPaper, ["files.write"]]);
    const held = (target: Place) => PermissionRules.heldOn(caretaker, target);
    const floorOnly = Permissions.FLOOR;
    assert.deepStrictEqual(held(onPaper), withFloor(["files.write"]));
    assert.deepStrictEqual(held(inGames), floorOnly, "the project of a server they hold");
    assert.deepStrictEqual(held(inA), floorOnly, "the organisation of a server they hold");
    assert.deepStrictEqual(held(onLobby), []);
    assert.deepStrictEqual(held(NODE), [], "the node has no floor");
    assert.deepStrictEqual(PermissionRules.nodePermissions(person(caretaker)), []);
    assert.deepStrictEqual(
      Arr.map([onPaper, inGames, inA, onLobby, inB], (target) =>
        PermissionRules.sees(caretaker, target),
      ),
      [true, true, true, false, false],
    );
  });

  it("lets a role on the node reach every organisation, as a person", () => {
    const held = (holder: PermissionRules.Holder, target: Place) =>
      PermissionRules.heldOn(holder, target);
    assert.deepStrictEqual(held(ADMIN, onFar), heldThere(NODE_ADMIN, onFar));
    assert.deepStrictEqual(held(ADMIN, NODE), withFloor(NODE_ADMIN));
    assert.deepStrictEqual(PermissionRules.nodePermissions(person(ADMIN)), withFloor(NODE_ADMIN));
    const watcher = holding([NODE, NODE_VIEWER]);
    assert.deepStrictEqual(held(watcher, onFar), heldThere(NODE_VIEWER, onFar));
    assert.deepStrictEqual(
      PermissionRules.nodePermissions(person(watcher)),
      withFloor(NODE_VIEWER),
    );
    assert.isTrue(PermissionRules.sees(watcher, onSite));
    assert.deepStrictEqual(
      [
        statusOf(person(watcher), "org.read", { place: inB }),
        statusOf(person(watcher), "power.read", { place: onFar }),
        statusOf(person(watcher), "config.read", { place: onFar }),
      ],
      ["allow", "allow", "deny"],
    );
    assert.strictEqual(PermissionRules.organisationsSeen(person(ADMIN)), "all");
    assert.strictEqual(PermissionRules.organisationsSeen(person(watcher)), "all");
  });

  it("holds grant ceilings: nobody hands out a permission they lack where it lands", () => {
    const operator = holding([inGames, OPERATOR]);
    const owner = holding([inGames, OWNER]);
    const coversRole = (holder: PermissionRules.Holder, held: Held, place: Place) =>
      PermissionRules.coversRole(holder, Permissions.closed(held), place);
    assert.isTrue(coversRole(operator, VIEWER, inGames));
    assert.isTrue(coversRole(operator, OPERATOR, onPaper));
    assert.isFalse(coversRole(operator, OWNER, onPaper));
    assert.isFalse(coversRole(operator, VIEWER, inWeb), "another project");
    assert.isFalse(coversRole(owner, VIEWER, inA), "above where they hold it");

    assert.isFalse(
      canGrantRoleOnScope(operator, VIEWER, inGames),
      "covering a role is not enough without managing members",
    );
    assert.isTrue(canGrantRoleOnScope(owner, OWNER, onPaper));
    assert.isFalse(canGrantRoleOnScope(owner, VIEWER, inWeb));
  });

  it("takes nothing for what a role names below its reach: it gives nothing there", () => {
    const ownerOnPaper = holding([onPaper, OWNER]);
    assert.isTrue(
      canGrantRoleOnScope(ownerOnPaper, OWNER, onPaper),
      "given a role on one server, they give it there",
    );
    assert.isFalse(
      canGrantRoleOnScope(ownerOnPaper, OWNER, inGames),
      "not on its project, where it would create servers",
    );
    const allItDoesThere = Arr.filter(Permissions.sorted(Permissions.closed(OWNER)), (id) =>
      Places.reaches(id, "unit"),
    );
    assert.isTrue(
      canGrantRoleOnScope(holding([onPaper, allItDoesThere]), OWNER, onPaper),
      "holding all the role does on a server is holding the role there",
    );
    const butOne = Arr.filter(allItDoesThere, (id) => id !== "servers.delete");
    assert.isFalse(canGrantRoleOnScope(holding([onPaper, butOne]), OWNER, onPaper));

    // A token is asked for nothing that would do nothing: the link its owner opens names only
    // permissions the page can show on that server.
    const decision = decide(token(holding([onPaper, VIEWER]), ownerOnPaper), "member.grant", {
      place: onPaper,
      handed: [grant(onPaper, OWNER)],
    });
    assert.strictEqual(decision.status, "deny");
    const asked = Arr.map(decision.extend ?? [], ({ permission }) => permission);
    assert.isAbove(asked.length, 0);
    assert.deepStrictEqual(
      Arr.filter(asked, (id) => !Places.reaches(id, "unit")),
      [],
    );
  });

  it("hands out roles on the node with access to the node, and within the giver's own rights", () => {
    const orgOwner = holding([inA, OWNER]);
    const nodeWriter = holding([NODE, [...NODE_OPERATOR, ...ACCESS_ON_NODE]]);
    const deputy = holding([
      NODE,
      [...NODE_OPERATOR, ...ACCESS_ON_NODE, "people.impersonate", "node.access"],
    ]);
    assert.deepStrictEqual(
      Arr.map([orgOwner, nodeWriter, PEOPLE, deputy, ADMIN], (holder) => [
        canGrantRoleOnScope(holder, NODE_VIEWER, NODE),
        canGrantRoleOnScope(holder, NODE_OPERATOR, NODE),
        canGrantRoleOnScope(holder, NODE_ADMIN, NODE),
        canGrantRoleOnScope(holder, OWNER, inB),
      ]),
      [
        [false, false, false, false],
        [false, false, false, false],
        [false, false, false, false],
        [true, true, false, false],
        [true, true, true, true],
      ],
      "an organisation's Owner, the node's accounts and members or its own permissions alone, giving access to the node, then Node Admin",
    );
    assert.isTrue(
      canGrantRoleOnScope(nodeWriter, [], inB),
      "managing members on the node manages them in every organisation",
    );

    const grants = (holder: PermissionRules.Holder, held: Held) =>
      decide(person(holder), "member.grant", {
        place: NODE,
        handed: [grant(NODE, held)],
      });
    assert.deepStrictEqual(grants(ADMIN, NODE_ADMIN), ALLOW);
    assert.deepStrictEqual(grants(PEOPLE, NODE_VIEWER), {
      status: "deny",
      reason: "Missing rights.",
      missing: [lacks("node.read", NODE)],
      cause: "ceiling",
    });
    assert.deepStrictEqual(
      grants(orgOwner, NODE_VIEWER),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("node.access", NODE)],
        cause: "rights",
      },
      "without the call's own right, nothing of the role handed out is named",
    );
    assert.deepStrictEqual(
      Arr.map(
        ["role.create", "role.update", "role.delete", "member.grant", "member.remove"] as const,
        (action) => PermissionRules.needsOf(action, { place: NODE })?.[0],
      ),
      Arr.map(Arr.range(1, 5), (): PermissionRules.Need => ({
        kind: "permission",
        permission: "node.access",
        place: NODE,
        ceiling: false,
      })),
    );
    assert.deepStrictEqual(
      PermissionRules.needsOf("member.update", { place: NODE, origin: inA }),
      [
        { kind: "permission", permission: "node.access", place: NODE, ceiling: false },
        { kind: "permission", permission: "members.manage", place: inA, ceiling: false },
      ],
      "moving someone from an organisation onto the node takes each end's own permission",
    );
    assert.deepStrictEqual(PermissionRules.needsOf("role.create", { place: inGames }), [
      { kind: "permission", permission: "roles.manage", place: inA, ceiling: false },
    ]);
  });

  it("rechecks every holder when a role is edited", () => {
    const raised: Held = [...VIEWER, "files.write", "backups.manage", "volumes.delete"];
    const editing = { place: inA, handed: [grant(onSite, raised)] };
    const decision = decide(person(holding([inA, OPERATOR])), "role.update", editing);
    assert.strictEqual(decision.status, "deny");
    assert.strictEqual(
      decision.cause,
      "rights",
      "managing roles in the organisation is missing too",
    );
    assert.deepStrictEqual(
      decide(
        person(holding([inA, [...OPERATOR, "members.manage", "roles.manage", "shares.manage"]])),
        "role.update",
        editing,
      ),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("backups.manage", onSite)],
        cause: "ceiling",
      },
    );
    assert.strictEqual(
      statusOf(person(holding([inA, OWNER])), "role.update", { place: inA, handed: [] }),
      "allow",
      "nobody holds it yet",
    );
    const nodeRole = [...NODE_VIEWER, "node.orgs", "node.recipes", "node.settings"] as const;
    assert.deepStrictEqual(
      decide(
        person(
          holding([NODE, [...NODE_VIEWER, ...ACCESS_ON_NODE, "people.impersonate", "node.access"]]),
        ),
        "role.update",
        {
          place: NODE,
          handed: [grant(NODE, nodeRole)],
        },
      ),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [
          lacks("node.orgs", NODE),
          lacks("node.recipes", NODE),
          lacks("node.settings", NODE),
        ],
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
      missing: [lacks("settings.write", onPaper)],
      cause: "rights",
    });
    assert.deepStrictEqual(decide(operator, "org.read", { place: inB }), PermissionRules.NO_TARGET);
    assert.strictEqual(statusOf(operator, "org.read", { place: inA }), "allow");
    assert.deepStrictEqual(decide(operator, "org.setBudget", { place: inA }), {
      status: "deny",
      reason: "Missing rights.",
      missing: [lacks("node.orgs", NODE)],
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
      PermissionRules.needsOf("unit.delete", { place: inA }),
      "an organisation has no project",
    );
    assert.strictEqual(
      decide(person(ADMIN), "power.restart", { place: inGames }).cause,
      "target",
      "a server's action lands on a server, never on its project",
    );
  });

  it("maps each node action to the permission it takes on the node", () => {
    const onNode = (action: Access.Action) =>
      Arr.filterMap(PermissionRules.needsOf(action, { place: inA, handed: [] }) ?? [], (need) =>
        need.kind === "permission" && need.place.kind === "node"
          ? Result.succeed(need.permission)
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
      "node.read": byString([
        "node.health.read",
        "node.operations.read",
        "system.read",
        "system.builds.read",
      ]),
      "node.orgs": byString([
        "org.create",
        "org.setBudget",
        "org.addPortRange",
        "org.releasePortRange",
        "org.setPortRanges",
        "org.setRecipePolicy",
      ]),
      "node.recipes": byString(["recipe.write", "system.builds.update"]),
      "node.settings": byString([
        "node.settings.update",
        "node.alerts.update",
        "gateway.reconcile",
        "system.update",
        "systemBackup.create",
        "systemBackup.delete",
        "org.setDomainVerification",
      ]),
      "node.orgs.delete": ["org.delete"],
      "members.read": ["person.list"],
      "people.manage": byString(["person.create", "person.update", "person.revokeSessions"]),
      "people.impersonate": ["person.resetPassword", "person.view"],
    });
  });

  it("refuses a node action for what is missing, never as a target that does not exist", () => {
    const nobody = person(holding());
    const owner = person(holding([inA, OWNER]));
    for (const subject of [nobody, owner]) {
      assert.deepStrictEqual(decide(subject, "system.update", {}), {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("node.settings", NODE)],
        cause: "rights",
      });
      assert.deepStrictEqual(decide(subject, "person.list", {}).missing, [
        lacks("members.read", NODE),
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
    const resets = (subject: PermissionRules.Subject, held: PermissionRules.Holder) =>
      decide(subject, "person.resetPassword", { letIn: held.grants });
    assert.deepStrictEqual(resets(person(PEOPLE), holding()), ALLOW, "they hold nothing");
    assert.deepStrictEqual(resets(person(PEOPLE), holding([onPaper, VIEWER])), {
      status: "deny",
      reason: "Missing rights.",
      missing: [
        lacks("console.read", onPaper),
        lacks("files.read", onPaper),
        lacks("settings.read", onPaper),
      ],
      cause: "ceiling",
    });
    assert.deepStrictEqual(resets(person(PEOPLE), ADMIN).cause, "ceiling");
    assert.deepStrictEqual(resets(person(ADMIN), ADMIN), ALLOW);
    assert.deepStrictEqual(resets(person(ADMIN), holding([inB, OWNER], [onPaper, VIEWER])), ALLOW);
    assert.deepStrictEqual(
      resets(person(holding([inA, OWNER])), holding([onPaper, VIEWER])).missing,
      [lacks("people.impersonate", NODE)],
      "covering the person is not enough without impersonating on the node",
    );
  });

  it("names only a reset's own right to whoever lacks it, and what the person holds after", () => {
    const resets = (subject: PermissionRules.Subject, held: PermissionRules.Holder) =>
      decide(subject, "person.resetPassword", { letIn: held.grants });
    assert.deepStrictEqual(
      resets(person(holding()), ADMIN),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("people.impersonate", NODE)],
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
      missing: Arr.map(
        [
          // The console
          "console.read",
          "console.send",
          "console.exec",
          // Power
          "power.control",
          "power.update",
          // Files and backups
          "files.read",
          "files.write",
          "backups.manage",
          // Volumes, settings and servers, in catalog order
          "volumes.manage",
          "volumes.delete",
          "settings.read",
          "settings.write",
          "secrets.manage",
          "org.manage",
          "servers.create",
          "servers.custom",
          "servers.delete",
          "projects.manage",
          // The network
          "network.manage",
          "network.forward",
          // The node itself
          "node.read",
          "node.orgs",
          "node.orgs.delete",
          "node.recipes",
          "node.settings",
        ] as const,
        (id) => lacks(id, NODE),
      ),
      cause: "ceiling",
    });
    assert.deepStrictEqual(
      resets(person(holding([inA, OWNER])), holding([inB, OWNER])),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("people.impersonate", NODE)],
        cause: "rights",
      },
      "a place the person holds that the resetter cannot see is no missing target",
    );
    // A new password is a way in as somebody who exists: no token gets one, whatever it holds,
    // and no link is offered for it.
    assert.deepStrictEqual(
      resets(token(holding([NODE, ["node.read"]]), ADMIN), holding([onPaper, VIEWER])),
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
        missing: [lacks("power.control", place)],
        cause: "rights",
      });
    }
    assert.strictEqual(decide(operator, "alert.update", { place: onFar }).cause, "target");
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, OPERATOR])), "alert.update", {
        place: onPaper,
      }),
      beyondToken([{ kind: "permission", permission: "power.control", scope: `unit:${paper}` }]),
    );
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, VIEWER])), "alert.update", {
        place: onPaper,
      }),
      beyondOwner([lacks("power.control", onPaper)]),
      "its owner only reads the alert too",
    );

    const nodeAlert = (subject: PermissionRules.Subject) =>
      statusOf(subject, "node.alerts.update", {});
    assert.deepStrictEqual(
      Arr.map(
        [
          operator,
          person(ADMIN),
          person(holding([NODE, NODE_OPERATOR])),
          person(holding([NODE, NODE_VIEWER])),
          token(holding([NODE, ["node.settings"]]), ADMIN),
          token(holding([NODE, ["node.read"]]), ADMIN),
        ],
        nodeAlert,
      ),
      ["deny", "allow", "deny", "deny", "allow", "deny"],
      "an alert about the node: whoever manages its settings, a token too",
    );
  });

  it("deletes a server for whoever may delete it there, or above it", () => {
    const deletes = (subject: PermissionRules.Subject) =>
      decide(subject, "unit.delete", { place: onPaper });
    assert.deepStrictEqual(deletes(person(holding([onPaper, HOST]))), ALLOW);
    assert.deepStrictEqual(deletes(person(holding([inGames, HOST]))), ALLOW);
    assert.deepStrictEqual(deletes(person(holding([onLobby, OWNER], [onPaper, VIEWER]))).missing, [
      lacks("servers.delete", onPaper),
    ]);
    assert.deepStrictEqual(deletes(person(holding([onPaper, ["servers.delete"]]))), ALLOW);
  });

  it("reaches a volume through its project, or through every server that mounts it", () => {
    const restorer = [...VIEWER, "files.write", "backups.manage", "volumes.delete"] as const;
    const shared = { place: inGames, mounters: [onPaper, onLobby] };
    const alone = { place: inGames, mounters: [onPaper] };
    const unmounted = { place: inGames, mounters: [] };
    const onBoth = person(holding([onPaper, HOST], [onLobby, HOST]));
    const paperHost = person(holding([onPaper, HOST]));
    const ACTIONS = [
      "volume.update",
      "volume.setBackupPolicy",
      "backup.list",
      "backup.create",
      "backup.delete",
      "backup.download",
    ] as const;
    const statuses = (subject: PermissionRules.Subject, facts: PermissionRules.Facts) =>
      Arr.map(ACTIONS, (action) => statusOf(subject, action, facts));
    const all = (status: "allow" | "deny") => Arr.map(ACTIONS, () => status);
    assert.deepStrictEqual(statuses(paperHost, alone), all("allow"), "mounted by their server");
    assert.deepStrictEqual(statuses(onBoth, shared), all("allow"), "mounted by both of theirs");
    assert.deepStrictEqual(statuses(paperHost, shared), all("deny"), "shared with another");
    assert.deepStrictEqual(statuses(paperHost, unmounted), all("deny"), "mounted by none");
    assert.deepStrictEqual(statuses(person(holding([inGames, HOST])), shared), all("allow"));
    assert.deepStrictEqual(
      decide(person(holding([onPaper, OWNER])), "volume.delete", alone).missing,
      [lacks("volumes.delete", inGames)],
      "deleting is the project's: only a volume no server mounts goes",
    );
    assert.deepStrictEqual(
      Arr.map(ACTIONS, (action) => statusOf(person(holding([onPaper, VIEWER])), action, alone)),
      ["deny", "deny", "allow", "deny", "deny", "allow"],
      "a Viewer on the server lists and downloads its backups, and nothing more",
    );
    assert.deepStrictEqual(
      decide(person(holding([inGames, VIEWER], [onPaper, HOST])), "volume.update", shared).missing,
      [lacks("volumes.manage", onLobby)],
      "asks for the least: the server that lacks it, when the caller sees every one",
    );
    assert.deepStrictEqual(decide(paperHost, "volume.update", unmounted).missing, [
      lacks("volumes.manage", inGames),
    ]);
    assert.deepStrictEqual(
      decide(person(holding([onPaper, OWNER], [onLobby, OPERATOR])), "volume.restore", shared),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("backups.manage", onLobby)],
        cause: "rights",
      },
    );
    assert.deepStrictEqual(
      statusOf(person(holding([onPaper, restorer], [onLobby, OWNER])), "volume.restore", shared),
      "deny",
      "restoring also stops every server: starting and stopping each",
    );
    assert.deepStrictEqual(statusOf(onBoth, "volume.restore", shared), "allow");
    assert.strictEqual(
      statusOf(person(holding([inGames, restorer])), "volume.restore", unmounted),
      "allow",
      "a volume nobody mounts stops nobody",
    );
  });

  it("names no server that shares a volume and that the caller cannot see", () => {
    const shared = { place: inGames, mounters: [onPaper, onLobby] };
    assert.deepStrictEqual(decide(person(holding([onPaper, HOST])), "volume.update", shared), {
      status: "deny",
      reason: "Missing rights. Another server uses this volume.",
      missing: [lacks("volumes.manage", inGames)],
      cause: "rights",
    });
    assert.deepStrictEqual(
      decide(
        token(holding([onPaper, HOST]), holding([onPaper, HOST], [onLobby, HOST])),
        "volume.update",
        shared,
      ),
      {
        status: "deny",
        reason:
          "The token lacks the rights for this. It would need every other server that uses this volume too, or the project.",
        missing: [lacks("volumes.manage", inGames)],
        cause: "rights",
      },
      "nor offers its owner a project they hold only through its servers, nor says they can",
    );
  });

  it("allows a token on a volume only what it and its owner both hold", () => {
    const alone = { place: inGames, mounters: [onPaper] };
    assert.deepStrictEqual(
      decide(token(holding([onPaper, HOST]), holding([inGames, HOST])), "volume.update", alone),
      ALLOW,
      "the token through the server, its owner through the project",
    );
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([onPaper, HOST])), "volume.update", alone),
      beyondToken([{ kind: "permission", permission: "volumes.manage", scope: `unit:${paper}` }]),
      "its extension asks for the server, not the project",
    );
    assert.deepStrictEqual(
      decide(token(holding([onPaper, HOST]), holding([onPaper, VIEWER])), "volume.update", alone),
      beyondOwner([lacks("volumes.manage", onPaper)]),
    );
  });

  it("needs editing files and restarting for save and restart", () => {
    const dataOnly = [...VIEWER, "files.write"] as const;
    const powerOnly = [...VIEWER, "power.control", "power.update"] as const;
    const saves = (held: Held) =>
      decide(person(holding([onPaper, held])), "files.saveAndRestart", { place: onPaper });
    assert.deepStrictEqual(saves(dataOnly).missing, [lacks("power.control", onPaper)]);
    assert.deepStrictEqual(saves(powerOnly).missing, [lacks("files.write", onPaper)]);
    assert.strictEqual(saves(OPERATOR).status, "allow");
    assert.strictEqual(
      statusOf(person(holding([onPaper, dataOnly])), "files.write", { place: onPaper }),
      "allow",
    );
  });

  it("runs a command in a server for whoever holds that, from one role", () => {
    const runs = (...held: ReadonlyArray<readonly [Place, Held]>) =>
      decide(person(holding(...held)), "console.exec", { place: onPaper });
    assert.strictEqual(runs([inGames, HOST]).status, "allow");
    assert.strictEqual(runs([inGames, OWNER]).status, "allow");
    assert.strictEqual(runs([onPaper, ["console.exec"]]).status, "allow");
    assert.deepStrictEqual(runs([inGames, OPERATOR]).missing, [lacks("console.exec", onPaper)]);
    assert.deepStrictEqual(
      runs([inGames, OPERATOR], [onPaper, ["settings.write"]]).missing,
      [lacks("console.exec", onPaper)],
      "what it brings, held from two roles, is not it",
    );
    assert.deepStrictEqual(
      decide(person(holding([inGames, OWNER])), "console.exec", { place: inGames }),
      PermissionRules.NO_TARGET,
    );
  });

  it("reveals a secret to whoever may write it, a token included", () => {
    const reveals = (subject: PermissionRules.Subject) =>
      decide(subject, "secret.reveal", { place: onPaper });
    assert.strictEqual(reveals(person(holding([inGames, OWNER]))).status, "allow");
    assert.deepStrictEqual(reveals(person(holding([inGames, OPERATOR]))).missing, [
      lacks("secrets.manage", onPaper),
    ]);
    assert.deepStrictEqual(
      reveals(person(holding([inGames, ["settings.write"]]))).missing,
      [lacks("secrets.manage", onPaper)],
      "editing settings is not reading their secrets",
    );
    for (const held of [HOST, ["secrets.manage"]] as const) {
      const holder = person(holding([inGames, held]));
      assert.strictEqual(reveals(holder).status, "allow");
      assert.strictEqual(statusOf(holder, "secret.write", { place: onPaper }), "allow");
    }
    assert.deepStrictEqual(reveals(token(holding([inA, OWNER]), holding([inA, OWNER]))), ALLOW);
    assert.deepStrictEqual(
      reveals(token(holding([inA, VIEWER]), holding([inA, OWNER]))),
      beyondToken([{ kind: "permission", permission: "secrets.manage", scope: `unit:${paper}` }]),
    );
  });

  it("allows a token what both it and its owner hold, and names what to add within its owner's", () => {
    const owner = holding([inA, OWNER]);
    const agent = token(holding([inGames, OPERATOR]), owner);
    assert.deepStrictEqual(decide(agent, "power.restart", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(
      decide(agent, "unit.delete", { place: onPaper }),
      beyondToken([{ kind: "permission", permission: "servers.delete", scope: `unit:${paper}` }]),
    );
    const reader = token(holding([inA, VIEWER]), owner);
    assert.deepStrictEqual(
      decide(reader, "volume.restore", { place: inGames, mounters: [onPaper, onLobby] }),
      beyondToken([
        { kind: "permission", permission: "backups.manage", scope: `unit:${paper}` },
        { kind: "permission", permission: "backups.manage", scope: `unit:${lobby}` },
        { kind: "permission", permission: "power.control", scope: `unit:${paper}` },
        { kind: "permission", permission: "power.control", scope: `unit:${lobby}` },
      ]),
      "exactly the permission grants that let it through, each where it is needed",
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onSite }),
      PermissionRules.NO_TARGET,
      "its owner holds the site, its own grants reach nothing of it",
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onFar }),
      PermissionRules.NO_TARGET,
    );
    assert.strictEqual(
      statusOf(token(holding([onPaper, VIEWER]), owner), "unit.create", { place: inGames }),
      "deny",
      "a grant inside the project reaches it",
    );
    assert.notDeepEqual(
      decide(token(holding([onPaper, VIEWER]), owner), "unit.create", { place: inGames }),
      PermissionRules.NO_TARGET,
    );

    const outgrown = token(holding([inGames, OWNER]), holding([inGames, VIEWER]));
    assert.deepStrictEqual(
      decide(outgrown, "power.restart", { place: onPaper }),
      beyondOwner([lacks("power.control", onPaper)]),
      "a token never acts above its owner, whatever its grants still say",
    );
    assert.deepStrictEqual(
      decide(token(holding([inGames, VIEWER]), holding([inGames, VIEWER])), "config.write", {
        place: onPaper,
      }),
      beyondOwner([lacks("settings.write", onPaper)]),
      "what the owner lacks too is not offered to add",
    );
  });

  it("lets a grant with no role carry its permissions on its place, and the floor that seeing it brings", () => {
    const agent = token(
      holding([onPaper, ["power.control", "power.update"]]),
      holding([inA, OWNER]),
    );
    assert.deepStrictEqual(decide(agent, "power.restart", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(
      decide(agent, "console.write", { place: onPaper }),
      beyondToken([{ kind: "permission", permission: "console.send", scope: `unit:${paper}` }]),
    );
    assert.deepStrictEqual(
      decide(agent, "power.restart", { place: onLobby }),
      PermissionRules.NO_TARGET,
    );
    assert.deepStrictEqual(decide(agent, "network.read", { place: onPaper }), ALLOW);
    assert.deepStrictEqual(decide(agent, "org.read", { place: inA }), ALLOW);
  });

  it("lets a token run node-wide and system actions when both it and its owner hold them", () => {
    const system = token(holding([NODE, NODE_ALL]), ADMIN);
    assert.deepStrictEqual(decide(system, "system.update", {}), ALLOW);
    assert.deepStrictEqual(decide(system, "org.delete", { place: inB }), ALLOW);
    assert.deepStrictEqual(
      decide(system, "person.create", {}),
      beyondToken([{ kind: "permission", permission: "people.manage", scope: "node" }]),
    );
    const delegate = token(holding([NODE, NODE_ADMIN]), ADMIN);
    for (const action of Access.Action.literals) {
      const facts: PermissionRules.Facts = {
        place: onPaper,
        origin: onPaper,
        mounters: [onPaper],
        handed: [grant(onPaper, VIEWER)],
      };
      const personal = Arr.some(
        PermissionRules.needsOf(action, facts) ?? [],
        (need) => need.kind === "person",
      );
      const allowed = personal ? PERSON_ONLY : decide(person(ADMIN), action, facts);
      assert.deepStrictEqual(decide(delegate, action, facts), allowed, action);
    }
    assert.deepStrictEqual(
      decide(token(holding([inA, OWNER]), ADMIN), "system.update", {}),
      beyondToken([{ kind: "permission", permission: "node.settings", scope: "node" }]),
      "the node is never hidden from a token: it is told what to add",
    );
    assert.deepStrictEqual(
      decide(token(holding([NODE, NODE_ADMIN]), holding([inA, OWNER])), "system.update", {}),
      beyondOwner([lacks("node.settings", NODE)]),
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
      // An alert on their own account, such as about their tokens.
      "alert.updateOwn",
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
          PermissionRules.needsOf(action, { place: onPaper, handed: [] }) ?? [],
          (need) => need.kind === "person",
        ),
      ),
      Arr.filter(Access.Action.literals, (action) => Arr.contains(noToken, action)),
      "and nothing else",
    );
  });

  it("keeps a person from minting a token above their own rights", () => {
    const owner = holding([inGames, OPERATOR]);
    const minting = (held: Held, place: Place) =>
      decide(person(owner), "token.mint", { handed: [grant(place, held)] });
    assert.deepStrictEqual(minting(OPERATOR, onPaper), ALLOW);
    assert.deepStrictEqual(minting(["power.control", "power.update"], onPaper), ALLOW);
    assert.deepStrictEqual(
      [minting(OWNER, onPaper).status, minting(OWNER, onPaper).cause],
      ["deny", "ceiling"],
    );
    assert.deepStrictEqual(minting(VIEWER, inWeb), PermissionRules.NO_TARGET);
    // Seeing a project from one server in it is not seeing its other servers: its floor would show them.
    const onOneServer = (place: Place) =>
      decide(person(holding([onPaper, OWNER])), "token.mint", {
        handed: [grant(place, ["status.read"])],
      });
    assert.deepStrictEqual(onOneServer(onPaper), ALLOW);
    assert.deepStrictEqual(onOneServer(inGames), {
      status: "deny",
      reason: "Missing rights.",
      missing: [lacks("status.read", inGames)],
      cause: "ceiling",
    });
    assert.deepStrictEqual(
      minting(["node.read"], NODE),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("status.read", NODE), lacks("node.read", NODE)],
        cause: "ceiling",
      },
      "the node is no secret, and it is beyond them, the floor a grant brings included",
    );
    assert.deepStrictEqual(
      decide(person(ADMIN), "token.mint", {
        handed: [grant(NODE, NODE_ADMIN), grant(inB, NODE_ALL)],
      }),
      ALLOW,
    );
    assert.deepStrictEqual(
      decide(person(holding([inB, OWNER])), "token.mint", {
        handed: [grant(inA, VIEWER)],
      }),
      PermissionRules.NO_TARGET,
      "a place handed out on that the minter cannot see does not exist for them",
    );
  });

  it("lets a Maintainer look after a server and its members, never spend or reach past it", () => {
    const maintainer = person(holding([inGames, MAINTAINER]));
    const allowed = (action: Access.Action, facts: PermissionRules.Facts = { place: onPaper }) =>
      statusOf(maintainer, action, facts);
    assert.deepStrictEqual(
      Arr.map(
        [
          "console.write",
          "power.restart",
          "power.update",
          "files.write",
          "unit.update",
          "secret.reveal",
          "unit.forward",
          "backup.delete",
        ] as const,
        (action) => allowed(action),
      ),
      Arr.makeBy(8, () => "allow"),
      "runs, updates and configures the server, its secrets, backups and private ports",
    );
    assert.deepStrictEqual(
      [
        allowed("console.exec"),
        allowed("unit.delete"),
        allowed("network.write"),
        allowed("unit.create", { place: inGames }),
        allowed("unit.custom", { place: inGames }),
        allowed("volume.create", { place: inGames }),
        allowed("volume.delete", { place: inGames }),
        allowed("share.create"),
        allowed("role.create", { place: inA }),
      ],
      Arr.makeBy(9, () => "deny"),
      "nothing that spends the organisation's budget, runs unvetted code or reaches its domains",
    );
    const granting = (held: Held) =>
      decide(maintainer, "member.grant", { place: onPaper, handed: [grant(onPaper, held)] });
    assert.deepStrictEqual(
      Arr.map([MAINTAINER, OPERATOR, VIEWER], (held) => granting(held).status),
      ["allow", "allow", "allow"],
      "invites their own friends up to their own role",
    );
    assert.deepStrictEqual(
      Arr.map([HOST, OWNER], (held) => [granting(held).status, granting(held).cause]),
      [
        ["deny", "ceiling"],
        ["deny", "ceiling"],
      ],
    );
    assert.strictEqual(
      statusOf(maintainer, "member.grant", { place: inWeb, handed: [grant(inWeb, VIEWER)] }),
      "deny",
      "another project's members are not theirs",
    );
  });

  it("takes back a membership only for whoever could have given it", () => {
    const PEOPLE_ON_NODE = person(PEOPLE);
    const maintainer = person(holding([inGames, MAINTAINER]));
    const removing = (held: Held) =>
      decide(maintainer, "member.remove", { place: onPaper, taken: [grant(onPaper, held)] });
    assert.strictEqual(removing(OPERATOR).status, "allow");
    assert.strictEqual(removing(MAINTAINER).status, "allow");
    assert.deepStrictEqual(
      [removing(HOST).status, removing(HOST).cause],
      ["deny", "ceiling"],
      "nobody removes someone who holds more than they do",
    );
    assert.deepStrictEqual(
      [
        statusOf(maintainer, "member.update", {
          place: inGames,
          origin: inGames,
          handed: [grant(inGames, VIEWER)],
          taken: [grant(inGames, OWNER)],
        }),
        statusOf(maintainer, "member.update", {
          place: inGames,
          origin: inGames,
          handed: [grant(inGames, VIEWER)],
          taken: [grant(inGames, OPERATOR)],
        }),
      ],
      ["deny", "allow"],
      "nor demotes them",
    );
    assert.strictEqual(
      statusOf(person(holding([inA, OWNER])), "member.remove", {
        place: inGames,
        taken: [grant(inGames, OWNER)],
      }),
      "allow",
      "an owner above takes back anything below",
    );
    const withdrawing = (held: Held) =>
      statusOf(maintainer, "invite.withdraw", {
        place: inGames,
        alsoPlaces: [onPaper],
        taken: [grant(inGames, held), grant(onPaper, held)],
      });
    assert.deepStrictEqual(
      [withdrawing(OPERATOR), withdrawing(HOST), withdrawing(OWNER)],
      ["allow", "deny", "deny"],
      "nor uninvites someone coming in above them",
    );
    // Roles of their own and members to manage: emptying a stronger role takes from its holders.
    const manager = person(holding([inA, [...OPERATOR, "members.manage", "roles.manage"]]));
    const stripping = (held: Held) =>
      statusOf(manager, "role.update", {
        place: inA,
        handed: [],
        taken: [grant(inGames, held)],
      });
    assert.deepStrictEqual(
      [stripping(["console.send"]), stripping(["servers.delete"])],
      ["allow", "deny"],
      "nor strips from a role what they could not give",
    );
    assert.strictEqual(
      statusOf(PEOPLE_ON_NODE, "member.remove", { place: NODE, taken: [grant(NODE, NODE_ADMIN)] }),
      "allow",
      "on the node, access to the node takes back what it may not hand out",
    );
  });

  it("checks a move on both ends and a grant where it lands", () => {
    const mover = person(holding([inGames, OWNER]));
    const moving = (to: Place) =>
      decide(mover, "member.update", {
        place: to,
        origin: onPaper,
        handed: [grant(to, OPERATOR)],
      });
    assert.strictEqual(moving(onLobby).status, "allow");
    assert.strictEqual(moving(inGames).status, "allow");
    assert.deepStrictEqual(moving(inWeb), PermissionRules.NO_TARGET, "a place they do not see");
    assert.deepStrictEqual(
      decide(mover, "member.update", {
        place: NODE,
        origin: onPaper,
        handed: [grant(NODE, OPERATOR)],
      }),
      {
        status: "deny",
        reason: "Missing rights.",
        missing: [lacks("node.access", NODE)],
        cause: "rights",
      },
      "the node is no secret, and it is beyond them: they are told the right the move takes",
    );
    assert.strictEqual(
      statusOf(person(holding([inGames, OWNER], [onSite, VIEWER])), "member.update", {
        place: onPaper,
        origin: onSite,
        handed: [grant(onPaper, VIEWER)],
      }),
      "deny",
      "no managing members where the member leaves",
    );
    assert.deepStrictEqual(
      decide(mover, "member.update", {
        place: onPaper,
        origin: onSite,
        handed: [grant(onPaper, VIEWER)],
      }),
      PermissionRules.NO_TARGET,
      "a membership on a server they do not see is not there for them",
    );

    const inviter = person(
      holding([inGames, [...OPERATOR, "members.manage", "roles.manage", "shares.manage"]]),
    );
    const granting = (held: Held) =>
      decide(inviter, "member.grant", { place: onPaper, handed: [grant(onPaper, held)] });
    assert.strictEqual(granting(OPERATOR).status, "allow");
    assert.deepStrictEqual([granting(OWNER).status, granting(OWNER).cause], ["deny", "ceiling"]);
  });

  it("says another server uses a volume, never which one the caller cannot see", () => {
    const volume = { place: inGames, mounters: [onPaper, onLobby] };
    const lobbyAdmin = holding([onLobby, OWNER]);
    assert.deepStrictEqual(decide(person(lobbyAdmin), "volume.restore", volume), {
      status: "deny",
      reason: "Missing rights. Another server uses this volume.",
      missing: [lacks("backups.manage", inGames)],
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
          "The token lacks the rights for this. It would need every other server that uses this volume too, or the project.",
        missing: [lacks("backups.manage", inGames), lacks("power.control", onLobby)],
        cause: "rights",
      },
      "nor offers to extend a token onto it",
    );
    assert.deepStrictEqual(
      decide(agent, "volume.restore", volume).missing,
      [
        lacks("backups.manage", onPaper),
        lacks("backups.manage", onLobby),
        lacks("power.control", onPaper),
        lacks("power.control", onLobby),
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
    const facts: ReadonlyArray<PermissionRules.Facts> = [
      { place: onPaper, origin: onFar },
      { place: inGames, mounters: [onPaper, onFar] },
      { place: onPaper, handed: [grant(onFar, OWNER)] },
      { place: onPaper, letIn: [grant(inB, OWNER)] },
      { place: onPaper, alsoPlaces: [onFar] },
      { place: onPaper, altPlace: onFar },
      { place: onFar, altPlace: onPaper },
    ];
    for (const action of Access.Action.literals) {
      for (const subject of subjects) {
        for (const fact of facts) {
          const decision = decide(subject, action, fact);
          for (const right of [...decision.missing, ...(decision.extend ?? [])]) {
            if ("scope" in right)
              assert.isFalse(hidden(right.scope), `${action} exposed ${right.scope}`);
          }
        }
      }
    }
  });

  it("lets either side revoke a share and explains a refusal on the visible side", () => {
    const revoke = (holder: PermissionRules.Holder) =>
      decide(person(holder), "share.revoke", { place: onPaper, altPlace: inB });
    assert.deepStrictEqual(revoke(holding([onPaper, OWNER])), ALLOW);
    assert.deepStrictEqual(revoke(holding([onPaper, VIEWER], [inB, OWNER])), ALLOW);
    for (const place of [onPaper, inB]) {
      assert.deepStrictEqual(revoke(holding([place, VIEWER])).missing, [
        lacks("shares.manage", place),
      ]);
    }
  });

  it("keeps custom workloads to custom images, and recipe servers to creating them", () => {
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
      Arr.map(customWork, () => [lacks("servers.custom", inGames)]),
    );
    assert.deepStrictEqual(
      Arr.map(customWork, (action) => statusOf(owner, action, onProject)),
      ["allow", "allow", "allow"],
    );
  });

  it("refuses custom workloads to everyone where only recipes run, but not deleting them", () => {
    const recipesOnly = { place: inGames, recipesOnly: true };
    const refused: PermissionRules.Decision = {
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
        statusOf(subject, "unit.delete", { place: onPaper, recipesOnly: true }),
        "allow",
      );
    }
    assert.isTrue(PermissionRules.bindsRecipePolicy("unit.custom"));
    assert.isFalse(PermissionRules.bindsRecipePolicy("unit.delete"));
  });

  it("refuses where only recipes run exactly what the panel says nobody can do there", () => {
    const bound = Arr.flatMap(Access.Action.literals, (action) =>
      PermissionRules.bindsRecipePolicy(action)
        ? Arr.flatMap(PermissionRules.needsOf(action, { place: onPaper }) ?? [], (need) =>
            need.kind === "permission" ? [need.permission] : [],
          )
        : [],
    );
    assert.deepStrictEqual(
      Arr.sort(Arr.dedupe(bound), Order.String),
      Arr.sort([...Permissions.RECIPES_ONLY_REFUSED], Order.String),
    );
  });

  it("weighs an organisation's backup policies exactly as the organisation itself", () => {
    for (const held of [OWNER, OPERATOR, VIEWER]) {
      const standing = holding([inA, held]);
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
    const seen = (subject: PermissionRules.Subject) => PermissionRules.organisationsSeen(subject);
    const affecting = (subject: PermissionRules.Subject) =>
      PermissionRules.organisationsAffecting(subject);
    assert.deepStrictEqual(
      Arr.map(
        [
          person(ADMIN),
          person(tenant),
          person(holding()),
          token(holding([NODE, NODE_VIEWER]), tenant),
          token(holding([inA, VIEWER]), ADMIN),
          token(holding([NODE, ["node.read"]]), ADMIN),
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
        ([subject, target]) => PermissionRules.reach(subject, target),
      ),
      ["covers", "none", "touches", "none", "covers"],
      "a token reaches no further than the lesser of it and its owner",
    );
  });
});
