/**
 * Who may do what. How a grant on one place holds on another is proved beside `PermissionScopes`,
 * and what the loader makes of a call's targets in `Authorizer.test.ts`.
 */
import { Access, Actions, BuiltInRoles, Ids, Permissions } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Str from "effect/String";

import * as PermissionRules from "./PermissionRules.ts";
import {
  type Facts,
  type Holder,
  NODE,
  type Place,
  scopeOf,
  type Subject,
} from "./PermissionRules.ts";

type Held = ReadonlyArray<Permissions.PermissionId>;

const suffix = (index: number) => `${Str.repeat(25)("0")}${index}`;
const inOrg = (index: number) => {
  const org = Ids.OrgId.make(`org_${suffix(index)}`);
  return { kind: "org", org } as const;
};
const inProject = (org: ReturnType<typeof inOrg>, index: number) =>
  ({ kind: "project", org: org.org, project: Ids.ProjectId.make(`prj_${suffix(index)}`) }) as const;
const onUnit = (project: ReturnType<typeof inProject>, index: number) =>
  ({ ...project, kind: "unit", unit: Ids.UnitId.make(`unt_${suffix(index)}`) }) as const;

const orgA = inOrg(1);
const orgB = inOrg(2);
const games = inProject(orgA, 1);
const web = inProject(orgA, 2);
const paper = onUnit(games, 1);
const lobby = onUnit(games, 2);
const site = onUnit(web, 3);
const far = onUnit(inProject(orgB, 3), 4);

const NAMES = new Map<string, string>(
  Object.entries({ node: NODE, orgA, orgB, games, web, paper, lobby, site, far }).map(
    ([name, place]) => [scopeOf(place), name],
  ),
);

const builtIn = (id: Ids.RoleId): Held =>
  BuiltInRoles.ALL_ROLES.find((role) => role.id === id)?.permissions ?? assert.fail(id);

const OWNER = builtIn(Access.OWNER_ROLE_ID);
const HOST = builtIn(Access.HOST_ROLE_ID);
const MAINTAINER = builtIn(Access.MAINTAINER_ROLE_ID);
const OPERATOR = builtIn(Access.OPERATOR_ROLE_ID);
const VIEWER = builtIn(Access.VIEWER_ROLE_ID);
const NODE_ADMIN = builtIn(Access.NODE_ADMIN_ROLE_ID);
const NODE_OPERATOR = builtIn(Access.NODE_OPERATOR_ROLE_ID);
const NODE_VIEWER = builtIn(Access.NODE_VIEWER_ROLE_ID);
/** Manages members and roles where they hold it, and runs servers. */
const MANAGER: Held = [...OPERATOR, "members.manage", "roles.manage"];

type Grants = ReadonlyArray<readonly [Place, Held]>;

const holding = (...grants: Grants): Holder =>
  grants.map(([place, held]) => ({ place, permissions: Permissions.closed(held) }));

const person = (...grants: Grants): Subject => {
  const held = holding(...grants);
  return { kind: "person", own: held, owner: held };
};
const token = (own: Holder, owner: Holder): Subject => ({ kind: "token", own, owner });

const ADMIN = holding([NODE, NODE_ADMIN]);
const admin = person([NODE, NODE_ADMIN]);
/** Manages the node's people and nothing else. */
const peopleManager = person([
  NODE,
  ["members.manage", "roles.manage", "people.manage", "people.impersonate", "node.access"],
]);

const NO_TARGET = "The target does not exist.";
const LACKS = "Missing rights.";
const OWNER_LACKS = "The token's owner lacks the rights for this.";
const CAN_ADD = "The token lacks the rights for this. Its owner can add them.";
const CANNOT_ADD = "The token lacks the rights for this.";
const PERSON_ONLY = "Sign in as a person to do this.";
const RECIPES_ONLY = "This organisation only runs recipes.";
const SHARED = "Another server uses this volume.";

const on = (right: Access.TokenPermissionGrant) =>
  `${right.permission} on ${NAMES.get(right.scope) ?? right.scope}`;

/** `allow`, or the reason and then each right it lacks. */
const answer = (subject: Subject, action: Access.Action, about: Facts | Place) => {
  const facts = "kind" in about ? { place: about } : about;
  const { extend, missing, reason, status } = PermissionRules.decide(subject, action, facts);
  if (status === "allow") return "allow";
  const lacking = missing.flatMap((right) => (right.kind === "permission" ? [on(right)] : []));
  if (extend !== undefined) {
    assert.deepStrictEqual(extend.map(on), lacking, "the link adds exactly what is missing");
  }
  return `${reason} ${lacking.join(", ")}`.trim();
};

type Case = readonly [
  what: string,
  subject: Subject,
  action: Access.Action,
  about: Facts | Place,
  answered: string,
];

const check = (cases: ReadonlyArray<Case>) => {
  for (const [what, subject, action, about, expected] of cases) {
    assert.deepStrictEqual(answer(subject, action, about), expected, `${what}: ${action}`);
  }
};

/** Anyone does these to their own account, and no token ever does. */
const OWN_ACCOUNT: ReadonlyArray<Access.Action> = [
  "invite.accept",
  "session.revoke",
  "pin.update",
  "token.list",
  "token.mint",
  "token.update",
  "token.revoke",
  "alert.updateOwn",
];
/** A way in as somebody, or into every secret: no token either. */
const WAYS_IN: ReadonlyArray<Access.Action> = [
  "person.resetPassword",
  "person.view",
  "masterKey.manage",
];

/** Where `action` can land, inside organisation A. */
const placeFor = (action: Access.Action): Place | undefined => {
  const { at } = Actions.ruleOf(action);
  if (at === "none") return undefined;
  if (at === "org" || at === "home") return orgA;
  return at === "project" ? games : paper;
};
const factsFor = (action: Access.Action): Facts => ({
  place: placeFor(action),
  mounters: [paper],
});

const SHARED_BY_TWO = { place: games, mounters: [paper, lobby] };
const ALONE = { place: games, mounters: [paper] };
const UNMOUNTED = { place: games, mounters: [] };

describe("access/PermissionRules", () => {
  it("refuses an action on any kind of place it cannot land on, to the node's admin too", () => {
    const lands = (action: Access.Action) =>
      [NODE, orgA, games, paper]
        .filter((place) => PermissionRules.decide(admin, action, { place }).cause !== "target")
        .map((place) => place.kind);
    assert.deepStrictEqual(
      (["org.update", "role.create", "unit.create", "unit.delete", "volume.update"] as const).map(
        lands,
      ),
      [["org"], ["node", "org"], ["project"], ["unit"], ["project", "unit"]],
    );
    assert.deepStrictEqual(lands("config.write"), ["org", "project", "unit"]);
    assert.deepStrictEqual(lands("member.grant"), ["node", "org", "project", "unit"]);
    check([["nothing found", admin, "power.restart", {}, NO_TARGET]]);
  });

  it("keeps a person's own account, and every way in as someone, from all tokens", () => {
    const agent = token(ADMIN, ADMIN);
    for (const action of Access.Action.literals) {
      const personal = OWN_ACCOUNT.includes(action) || WAYS_IN.includes(action);
      const expected = personal ? PERSON_ONLY : answer(admin, action, factsFor(action));
      assert.deepStrictEqual(answer(agent, action, factsFor(action)), expected, action);
    }
    const free = [...OWN_ACCOUNT, "org.read", "share.list"];
    assert.sameMembers(
      Access.Action.literals.filter(
        (action) => PermissionRules.needsOf(action, factsFor(action))?.length === 0,
      ),
      free,
      "all else takes a permission",
    );
    for (const action of OWN_ACCOUNT) {
      assert.strictEqual(answer(person([paper, []]), action, factsFor(action)), "allow", action);
    }
  });

  it("allows a person what they hold, and names what they lack or hides what they cannot see", () => {
    const operator = person([games, OPERATOR]);
    const maintainer = person([games, MAINTAINER]);
    const nobody = person();
    check([
      ["runs it", operator, "power.restart", paper, "allow"],
      ["cannot edit it", operator, "config.write", paper, `${LACKS} settings.write on paper`],
      ["reads their organisation", operator, "org.read", orgA, "allow"],
      ["another organisation", operator, "org.read", orgB, NO_TARGET],
      ["another project", operator, "power.restart", site, NO_TARGET],
      ["the node's to set", operator, "org.setBudget", orgA, `${LACKS} node.orgs on node`],
      ["the node is no secret", nobody, "system.update", {}, `${LACKS} node.settings on node`],
      ["the node reaches all", person([NODE, NODE_VIEWER]), "power.read", far, "allow"],
      [
        "settings are not secrets",
        person([games, ["settings.write"]]),
        "secret.reveal",
        paper,
        `${LACKS} secrets.manage on paper`,
      ],
      ["looks after a server", maintainer, "unit.update", paper, "allow"],
      [
        "runs no unvetted code",
        maintainer,
        "console.exec",
        paper,
        `${LACKS} console.exec on paper`,
      ],
      ["spends no budget", maintainer, "unit.create", games, `${LACKS} servers.create on games`],
      [
        "one server creates none",
        person([paper, OWNER]),
        "unit.create",
        games,
        `${LACKS} servers.create on games`,
      ],
      ["deletes their own server", person([paper, HOST]), "unit.delete", paper, "allow"],
      [
        "needs both rights",
        person([paper, [...VIEWER, "files.write"]]),
        "files.saveAndRestart",
        paper,
        `${LACKS} power.control on paper`,
      ],
    ]);
  });

  it("refuses unvetted workloads to everyone where only recipes run", () => {
    const refused = Access.Action.literals.filter(
      (action) =>
        PermissionRules.decide(admin, action, { ...factsFor(action), recipesOnly: true }).reason ===
        RECIPES_ONLY,
    );
    assert.deepStrictEqual(refused, ["unit.custom", "build.create", "console.exec"]);
    const permissions = refused.flatMap((action) => Actions.ruleOf(action).takes ?? []);
    assert.deepStrictEqual(
      Permissions.sorted(permissions),
      Permissions.sorted([...Permissions.RECIPES_ONLY_REFUSED]),
      "what the panel says nobody can do there",
    );
  });

  it("allows a token what both it and its owner hold, and offers only what its owner can add", () => {
    const owner = holding([orgA, OWNER]);
    const operator = token(holding([games, OPERATOR]), owner);
    const onPaper = token(holding([paper, ["power.control"]]), owner);
    const outgrown = token(holding([games, OWNER]), holding([games, VIEWER]));
    const formerAdmin = token(ADMIN, owner);
    check([
      ["both hold it", operator, "power.restart", paper, "allow"],
      [
        "its owner can add it",
        operator,
        "unit.delete",
        paper,
        `${CAN_ADD} servers.delete on paper`,
      ],
      ["beyond its grants", operator, "power.restart", site, NO_TARGET],
      ["beyond its owner", operator, "power.restart", far, NO_TARGET],
      ["a permission alone", onPaper, "power.restart", paper, "allow"],
      ["the floor comes with it", onPaper, "network.read", paper, "allow"],
      ["and nothing else", onPaper, "console.write", paper, `${CAN_ADD} console.send on paper`],
      [
        "never above its owner",
        outgrown,
        "power.restart",
        paper,
        `${OWNER_LACKS} power.control on paper`,
      ],
      [
        "the node is no secret",
        token(owner, ADMIN),
        "system.update",
        {},
        `${CAN_ADD} node.settings on node`,
      ],
      [
        "its owner left the node",
        formerAdmin,
        "system.update",
        {},
        `${OWNER_LACKS} node.settings on node`,
      ],
      ["but still acts within", formerAdmin, "power.restart", paper, "allow"],
    ]);
  });

  it("reaches a volume through its project, or through every server that mounts it", () => {
    const paperHost = person([paper, HOST]);
    const bothHost = person([paper, HOST], [lobby, HOST]);
    const paperToken = holding([paper, HOST]);
    check([
      ["the project", person([games, HOST]), "volume.update", SHARED_BY_TWO, "allow"],
      ["its only server", paperHost, "volume.update", ALONE, "allow"],
      ["every server", bothHost, "volume.update", SHARED_BY_TWO, "allow"],
      ["no server", paperHost, "volume.update", UNMOUNTED, `${LACKS} volumes.manage on games`],
      [
        "one of two, the other unseen",
        paperHost,
        "volume.update",
        SHARED_BY_TWO,
        `${LACKS} ${SHARED} volumes.manage on games`,
      ],
      [
        "one of two, the other seen",
        person([games, VIEWER], [paper, HOST]),
        "volume.update",
        SHARED_BY_TWO,
        `${LACKS} volumes.manage on lobby`,
      ],
      [
        "only the project deletes",
        person([paper, OWNER]),
        "volume.delete",
        ALONE,
        `${LACKS} volumes.delete on games`,
      ],
      ["reads its backups", person([paper, VIEWER]), "backup.download", ALONE, "allow"],
      ["restores and stops both", bothHost, "volume.restore", SHARED_BY_TWO, "allow"],
      [
        "cannot stop one",
        person([paper, OWNER], [lobby, [...VIEWER, "files.write", "backups.manage"]]),
        "volume.restore",
        SHARED_BY_TWO,
        `${LACKS} power.control on lobby`,
      ],
      [
        "the token by the server, its owner by the project",
        token(paperToken, holding([games, HOST])),
        "volume.update",
        ALONE,
        "allow",
      ],
      [
        "asks for the server, not the project",
        token(holding([games, VIEWER]), paperToken),
        "volume.update",
        ALONE,
        `${CAN_ADD} volumes.manage on paper`,
      ],
      [
        "never offers an unseen server",
        token(paperToken, holding([paper, HOST], [lobby, HOST])),
        "volume.update",
        SHARED_BY_TWO,
        `${CANNOT_ADD} ${SHARED} volumes.manage on games`,
      ],
    ]);
  });

  it("lets nobody hand out more than they hold where it lands", () => {
    const manager = person([games, MANAGER]);
    const orgOwner = person([orgA, OWNER]);
    const giving = (place: Place, held: Held): Facts => ({ place, handed: holding([place, held]) });
    const minting = (place: Place, held: Held): Facts => ({ handed: holding([place, held]) });
    check([
      ["their own role", manager, "member.grant", giving(paper, OPERATOR), "allow"],
      [
        "a stronger one",
        manager,
        "member.grant",
        giving(paper, [...OPERATOR, "servers.delete"]),
        `${LACKS} servers.delete on paper`,
      ],
      [
        "without managing members",
        person([games, OPERATOR]),
        "member.grant",
        giving(paper, OWNER),
        `${LACKS} members.manage on paper`,
      ],
      ["where they see nothing", manager, "member.grant", giving(web, VIEWER), NO_TARGET],
      [
        "a role edit, on whoever holds it",
        person([orgA, MANAGER]),
        "role.update",
        { place: orgA, handed: holding([site, ["servers.delete"]]) },
        `${LACKS} servers.delete on site`,
      ],
      ["a role nobody holds yet", orgOwner, "role.update", orgA, "allow"],
      ["a token within their own", manager, "token.mint", minting(paper, OPERATOR), "allow"],
      [
        "a token beyond their own",
        manager,
        "token.mint",
        minting(paper, ["settings.write"]),
        `${LACKS} settings.write on paper`,
      ],
      ["a token where they see nothing", manager, "token.mint", minting(web, VIEWER), NO_TARGET],
      [
        "the floor of a project seen from one server",
        person([paper, OWNER]),
        "token.mint",
        minting(games, ["members.read"]),
        `${LACKS} status.read on games, members.read on games`,
      ],
      [
        "the node, from an organisation",
        orgOwner,
        "member.grant",
        giving(NODE, NODE_VIEWER),
        `${LACKS} node.access on node`,
      ],
      [
        "the node, by who manages its people",
        peopleManager,
        "member.grant",
        giving(NODE, ["node.read"]),
        `${LACKS} node.read on node`,
      ],
      ["the node, by its admin", admin, "member.grant", giving(NODE, NODE_ADMIN), "allow"],
    ]);
    const { cause } = PermissionRules.decide(manager, "member.grant", giving(paper, OWNER));
    assert.strictEqual(cause, "ceiling");
  });

  it("lists as grantable exactly what granting then allows", () => {
    const deputy: Held = [...NODE_OPERATOR, "members.manage", "people.impersonate", "node.access"];
    const holders = [
      holding([orgA, OWNER]),
      holding([paper, OWNER]),
      holding([games, MANAGER]),
      holding([NODE, [...NODE_OPERATOR, "members.manage"]]),
      holding([NODE, deputy]),
      ADMIN,
    ];
    let grantable = 0;
    for (const own of holders) {
      for (const place of [NODE, orgA, games, paper, far]) {
        for (const role of BuiltInRoles.ALL_ROLES) {
          const permissions = Permissions.closed(role.permissions);
          const listed = PermissionRules.canGrantRole(own, permissions, place);
          const { status } = PermissionRules.decide(
            { kind: "person", own, owner: own },
            "member.grant",
            { place, handed: [{ place, permissions }] },
          );
          assert.strictEqual(listed, status === "allow", `${role.name} on ${place.kind}`);
          grantable += listed ? 1 : 0;
        }
      }
    }
    assert.isAbove(grantable, 0);
  });

  it("lets only who could give a role take it back, but for the node's own", () => {
    const manager = person([games, MANAGER]);
    const taking = (place: Place, held: Held): Facts => ({ place, taken: holding([place, held]) });
    const status = (subject: Subject, action: Access.Action, facts: Facts) =>
      PermissionRules.decide(subject, action, facts).status;
    for (const action of ["member.remove", "invite.withdraw"] as const) {
      assert.deepStrictEqual(
        [OPERATOR, MANAGER, HOST, OWNER].map((held) =>
          status(manager, action, taking(paper, held)),
        ),
        ["allow", "allow", "deny", "deny"],
        action,
      );
    }
    const demoting = { ...taking(games, OWNER), handed: holding([games, VIEWER]) };
    assert.strictEqual(status(manager, "member.update", demoting), "deny");
    const stripping = { place: orgA, taken: holding([games, ["servers.delete"]]) };
    assert.strictEqual(status(person([orgA, MANAGER]), "role.update", stripping), "deny");
    assert.strictEqual(status(peopleManager, "member.remove", taking(NODE, NODE_ADMIN)), "allow");
  });

  it("checks a move where the member leaves and where they land", () => {
    const mover = person([games, OWNER], [site, VIEWER]);
    const moving = (from: Place, to: Place): Facts => ({
      place: to,
      also: [from],
      handed: holding([to, VIEWER]),
    });
    check([
      ["within reach", mover, "member.update", moving(paper, lobby), "allow"],
      [
        "leaving where they manage nobody",
        mover,
        "member.update",
        moving(site, paper),
        `${LACKS} members.manage on site`,
      ],
      ["landing unseen", mover, "member.update", moving(paper, far), NO_TARGET],
      ["leaving unseen", mover, "member.update", moving(far, paper), NO_TARGET],
      [
        "onto the node",
        mover,
        "member.update",
        moving(paper, NODE),
        `${LACKS} node.access on node`,
      ],
    ]);
  });

  it("lets a person in as someone only when they hold all that person does", () => {
    const inAs = (...grants: Grants): Facts => ({ letIn: holding(...grants) });
    const reset = "person.resetPassword";
    check([
      ["someone with nothing", peopleManager, reset, inAs(), "allow"],
      ["someone below them", admin, reset, inAs([orgB, OWNER], [paper, VIEWER]), "allow"],
      [
        "someone above them",
        peopleManager,
        reset,
        inAs([paper, ["console.read"]]),
        `${LACKS} console.read on paper`,
      ],
      [
        "who may not, told nothing of them",
        person([orgA, OWNER]),
        reset,
        inAs([orgB, OWNER]),
        `${LACKS} people.impersonate on node`,
      ],
    ]);
  });

  it("lets either side revoke a share, and explains a refusal on the side they see", () => {
    const share = { place: paper, alt: orgB };
    check([
      ["the giver", person([paper, OWNER]), "share.revoke", share, "allow"],
      ["the receiver", person([orgB, OWNER]), "share.revoke", share, "allow"],
      [
        "seen by the giver",
        person([paper, VIEWER]),
        "share.revoke",
        share,
        `${LACKS} shares.manage on paper`,
      ],
      [
        "seen by the receiver",
        person([orgB, VIEWER]),
        "share.revoke",
        share,
        `${LACKS} shares.manage on orgB`,
      ],
      ["seen by neither", person([site, OWNER]), "share.revoke", share, NO_TARGET],
    ]);
  });

  it("names nothing the caller cannot see, whichever fact of any action holds it", () => {
    const subjects = [
      person([orgA, OWNER]),
      person([paper, VIEWER]),
      token(holding([paper, VIEWER]), holding([orgA, OWNER])),
    ];
    const facts: ReadonlyArray<Facts> = [
      { place: games, mounters: [paper, far] },
      { place: paper, also: [far] },
      { place: paper, handed: holding([far, OWNER]) },
      { place: paper, taken: holding([far, OWNER]) },
      { place: paper, letIn: holding([orgB, OWNER]) },
      { place: paper, alt: far },
      { place: far, alt: paper },
    ];
    for (const action of Access.Action.literals) {
      for (const subject of subjects) {
        for (const fact of facts) {
          const { extend = [], missing } = PermissionRules.decide(subject, action, fact);
          const named = [...missing, ...extend]
            .map((right) => ("scope" in right ? right.scope : ""))
            .join();
          assert.notInclude(named, far.unit, action);
          assert.notInclude(named, orgB.org, action);
        }
      }
    }
  });

  it("tells which organisations a caller sees, and which can change what it may do", () => {
    const tenant = holding([orgA, OWNER]);
    const both = holding([orgA, VIEWER], [orgB, VIEWER]);
    const [a, b] = [orgA.org, orgB.org];
    const cases = [
      [admin, "all", "all"],
      [person([paper, VIEWER]), new Set([a]), new Set([a])],
      [token(ADMIN, tenant), new Set([a]), "all"],
      [token(tenant, ADMIN), new Set([a]), "all"],
      [token(both, holding([orgB, VIEWER])), new Set([b]), new Set([a, b])],
    ] as const;
    for (const [subject, seen, affecting] of cases) {
      assert.deepStrictEqual(PermissionRules.organisationsSeen(subject), seen);
      assert.deepStrictEqual(PermissionRules.organisationsAffecting(subject), affecting);
    }
    assert.deepStrictEqual(PermissionRules.nodePermissions(token(ADMIN, tenant)), []);
    const inside = token(holding([paper, VIEWER]), tenant);
    assert.deepStrictEqual(
      [paper, games, lobby, far].map((place) => PermissionRules.reach(inside, place)),
      ["covers", "touches", "none", "none"],
    );
  });
});
