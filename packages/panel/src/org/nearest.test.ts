import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { listedPlace } from "../test/fixtures.ts";
import {
  alsoToDo,
  askableOn,
  bringing,
  givingOf,
  matches,
  nearestOf,
  NO_FILTER,
  type Person,
  type Place,
  peopleAt,
  namesOf,
  placesFor,
  sectionsAt,
  tallyOf,
} from "./nearest.ts";

const OWNER = BuiltInRoles.OWNER_ROLE_ID;
const HOST = BuiltInRoles.HOST_ROLE_ID;
const OPERATOR = BuiltInRoles.OPERATOR_ROLE_ID;
const VIEWER = BuiltInRoles.VIEWER_ROLE_ID;
const KEEPER = "rol_keeper";

const ROLES: ReadonlyArray<Schemas["MembershipRole"]> = [
  ...BuiltInRoles.TENANT_ROLES.map((role) => ({
    id: role.id,
    name: role.name,
    permissions: [...Permissions.sorted(Permissions.closed(role.permissions))],
    builtIn: true,
  })),
  { id: KEEPER, name: "Keeper", permissions: ["members.read", "shares.manage"], builtIn: false },
];

const acme: Place = { kind: "org", org: "acme" };
const games: Place = { kind: "project", org: "acme", project: "games" };
const paper: Place = { kind: "unit", org: "acme", project: "games", unit: "paper" };

/** Where each place the list names sits, and its names, as the list answers them. */
const PLACES = [
  listedPlace("org:acme", ["Acme"]),
  listedPlace("project:games", ["Acme", "games"], { org: "acme" }),
  listedPlace("project:web", ["Acme", "web"], { org: "acme" }),
  listedPlace("unit:paper", ["Acme", "games", "paper"], { org: "acme", project: "games" }),
  listedPlace("unit:lobby", ["Acme", "games", "lobby"], { org: "acme", project: "games" }),
  listedPlace("node", []),
];

const grant = (username: string, scope: string, roleId: string): Schemas["Membership"] => ({
  id: `${username}@${scope}`,
  person: { id: username, username, disabled: false },
  scope,
  roleId,
  createdAt: "2026-03-01T10:00:00Z",
});

/** Six people around the games project: on it, above it, inside it, and on the node. */
const LIST = {
  roles: ROLES,
  places: PLACES,
  memberships: [
    grant("ada", "org:acme", OWNER),
    grant("ada", "project:games", VIEWER),
    grant("bea", "org:acme", VIEWER),
    grant("cid", "project:games", HOST),
    grant("dot", "unit:paper", OPERATOR),
    grant("dot", "unit:lobby", KEEPER),
    grant("eli", "unit:lobby", VIEWER),
    grant("fay", "project:web", OWNER),
    grant("root", "node", BuiltInRoles.NODE_ADMIN_ROLE_ID),
  ],
};

/** The one of `people` called `name`. */
const who = (people: ReadonlyArray<Person>, name: string) => {
  const found = people.find((person) => person.person.username === name);
  if (found === undefined) throw new Error(`nobody called ${name}`);
  return found;
};

const at = (target: Place) => {
  const people = peopleAt(LIST, target);
  return { people, sections: sectionsAt(people, target) };
};
const names = (people: ReadonlyArray<{ readonly person: { readonly username: string } }>) =>
  people.map(({ person }) => person.username);

describe("nearest first", () => {
  it("files each person once under the nearest place that gives them access", () => {
    const { people, sections } = at(games);
    expect(sections.map((section) => [section.id, names(section.people)])).toEqual([
      ["project:games", ["ada", "cid"]],
      ["org:acme", ["bea"]],
      ["part", ["dot", "eli"]],
    ]);
    expect(sections.reduce((sum, section) => sum + section.people.length, 0)).toBe(people.length);
    expect(names(people)).not.toContain("root");
    expect(names(people)).not.toContain("fay");
  });

  it("keeps an empty Added here, drops empty sections above, and opens the nearest one with anyone", () => {
    const { sections } = at(paper);
    expect(sections.map((section) => [section.id, names(section.people)])).toEqual([
      ["unit:paper", ["dot"]],
      ["project:games", ["ada", "cid"]],
      ["org:acme", ["bea"]],
    ]);
    const map = at({ ...paper, unit: "map" }).sections;
    expect(map[0]?.people).toEqual([]);
    expect(nearestOf(map)).toBe("project:games");
    const org = at(acme).sections;
    expect(org.map((section) => section.id)).toEqual(["org:acme", "part"]);
    const [first, part] = org;
    if (first === undefined || part === undefined) throw new Error("two sections");
    expect(nearestOf([{ ...first, people: [] }, part])).toBe("part");
  });

  it("tallies a shut section by role, and those who hold a part by the part", () => {
    const { sections } = at(acme);
    const [here, part] = sections;
    if (here === undefined || part === undefined) throw new Error("two sections");
    expect(tallyOf(here, acme)).toEqual([
      { key: OWNER, count: 1 },
      { key: VIEWER, count: 1 },
    ]);
    expect(tallyOf(part, acme)).toEqual([
      { key: "project:games", count: 3 },
      { key: "project:web", count: 1 },
    ]);
  });

  it("places and names what the list names from the list alone, leaving out a place gone since", () => {
    const GONE = { ...listedPlace("unit:gone", []), path: null };
    const dot = who(at(acme).people, "dot");
    expect(dot.inside.map((grant) => grant.place)).toEqual([paper, { ...paper, unit: "lobby" }]);
    const nameOf = namesOf({
      places: [listedPlace("unit:far", ["A", "B", "C"], { org: "acme", project: "away" }), GONE],
    });
    expect(["org:acme", "project:away", "unit:far", "unit:gone"].map(nameOf)).toEqual([
      "A",
      "B",
      "C",
      undefined,
    ]);
    const gone = peopleAt(
      {
        roles: ROLES,
        places: [GONE],
        memberships: [grant("gus", "unit:gone", VIEWER)],
      },
      acme,
    );
    expect(gone).toEqual([]);
  });

  it("finds a person or a role by name, and a role from the Roles page exactly", () => {
    const { people } = at(games);
    const found = (filter: Partial<typeof NO_FILTER>) =>
      names(people.filter((person) => matches(person, { ...NO_FILTER, ...filter })));
    expect(found({ text: " BE " })).toEqual(["bea"]);
    expect(found({ text: "keep" })).toEqual(["dot"]);
    expect(found({ role: VIEWER })).toEqual(["ada", "bea", "eli"]);
    expect(found({ text: "a", role: OWNER })).toEqual(["ada"]);
  });

  it("asks who can on all of the place, and on the parts someone holds", () => {
    const { people } = at(games);
    const can = (id: Permissions.PermissionId) =>
      names(people.filter((person) => matches(person, { ...NO_FILTER, can: id })));
    expect(can("console.send")).toEqual(["ada", "cid", "dot"]);
    expect(can("members.read")).toEqual(["ada", "bea", "cid", "dot", "eli"]);
    expect(can("power.read")).toEqual(["ada", "bea", "cid", "dot", "eli"]);
    const dot = who(people, "dot");
    expect(givingOf(dot, "console.send").map((grant) => grant.scope)).toEqual(["unit:paper"]);
    expect(givingOf(dot, "shares.manage").map((grant) => grant.scope)).toEqual(["unit:lobby"]);
    const ada = who(people, "ada");
    expect(givingOf(ada, "console.send").map((grant) => grant.scope)).toEqual(["org:acme"]);
    expect(givingOf(ada, "console.read").map((grant) => grant.scope)).toEqual([
      "project:games",
      "org:acme",
    ]);
  });

  it("asks of who can delete a server running a custom image the permission for one too", () => {
    const people = peopleAt(
      {
        ...LIST,
        memberships: [grant("ann", "unit:paper", HOST), grant("bob", "unit:paper", OWNER)],
      },
      paper,
    );
    const deleting = (customImage: boolean) =>
      names(
        people.filter((person) =>
          matches(person, {
            ...NO_FILTER,
            can: "servers.delete",
            also: alsoToDo("servers.delete", customImage),
          }),
        ),
      );
    expect(deleting(false)).toEqual(["ann", "bob"]);
    // Host deletes servers but runs no custom image: the node refuses it this one.
    expect(deleting(true)).toEqual(["bob"]);
    expect(alsoToDo("power.control", true)).toEqual([]);
  });

  it("finds who can on a part of the place, though their access on all of it does not give it", () => {
    const people = peopleAt(
      {
        ...LIST,
        memberships: [
          grant("ann", "org:acme", VIEWER),
          grant("ann", "unit:paper", HOST),
          grant("bob", "unit:paper", HOST),
        ],
      },
      acme,
    );
    const can = (id: Permissions.PermissionId) =>
      names(people.filter((person) => matches(person, { ...NO_FILTER, can: id })));
    expect(can("console.send")).toEqual(["ann", "bob"]);
    expect(givingOf(who(people, "ann"), "console.send").map((each) => each.scope)).toEqual([
      "unit:paper",
    ]);
    expect(givingOf(who(people, "ann"), "console.read").map((each) => each.scope)).toEqual([
      "org:acme",
    ]);
  });

  it("credits who can on a part only to the grant that brings it there", () => {
    const people = peopleAt(
      {
        ...LIST,
        memberships: [
          grant("ann", "org:acme", VIEWER),
          grant("ann", "project:games", OPERATOR),
          grant("ann", "unit:paper", VIEWER),
        ],
      },
      acme,
    );
    expect(givingOf(who(people, "ann"), "power.control").map((each) => each.scope)).toEqual([
      "project:games",
    ]);
  });

  it("finds nobody able to do on a place what their grant inside it cannot reach", () => {
    const list = { ...LIST, memberships: [grant("own", "unit:paper", OWNER)] };
    const owner = who(peopleAt(list, acme), "own");
    expect(givingOf(owner, "projects.manage")).toEqual([]);
    expect(givingOf(owner, "servers.create")).toEqual([]);
    expect(givingOf(owner, "servers.delete").map((each) => each.scope)).toEqual(["unit:paper"]);
    const here = who(peopleAt(list, paper), "own").held;
    expect(here.has("servers.delete")).toBe(true);
    expect(here.has("projects.manage")).toBe(false);
    expect(askableOn(paper)).not.toContain("servers.create");
    expect(askableOn(games)).toContain("servers.create");
    expect(askableOn(games)).not.toContain("projects.manage");
    expect(askableOn(acme)).toContain("projects.manage");
  });

  it("never finds a disabled person able to do anything", () => {
    const people = peopleAt(
      {
        ...LIST,
        memberships: LIST.memberships.map((each) =>
          each.person.username === "cid"
            ? { ...each, person: { ...each.person, disabled: true } }
            : each,
        ),
      },
      games,
    );
    const can = (id: Permissions.PermissionId) =>
      names(people.filter((person) => matches(person, { ...NO_FILTER, can: id })));
    expect(can("console.send")).toEqual(["ada", "dot"]);
    expect(can("power.read")).not.toContain("cid");
    expect(givingOf(who(people, "cid"), "console.send")).toEqual([]);
    expect(
      names(people.filter((person) => matches(person, { ...NO_FILTER, text: "cid" }))),
    ).toEqual(["cid"]);
  });

  it("traces each permission held to the grants that bring it, the floor to any of them", () => {
    const { people } = at(games);
    const ada = who(people, "ada");
    expect(bringing(ada, "files.write", games).map((grant) => grant.scope)).toEqual(["org:acme"]);
    expect(bringing(ada, "power.read", games).map((grant) => grant.scope)).toEqual([
      "project:games",
      "org:acme",
    ]);
    const dot = who(people, "dot");
    expect(dot.held).toEqual(new Set(Permissions.FLOOR));
    expect(placesFor(dot, games)).toEqual([paper, { ...paper, unit: "lobby" }]);
    expect(bringing(dot, "network.read", games).map((grant) => grant.scope)).toEqual([
      "unit:paper",
      "unit:lobby",
    ]);
  });

  it("looks first at the part someone was found by, when they cannot on all of the place", () => {
    const people = peopleAt(
      {
        roles: ROLES,
        places: PLACES,
        memberships: [
          grant("mia", "org:acme", VIEWER),
          grant("mia", "project:games", OPERATOR),
          grant("mia", "unit:paper", VIEWER),
        ],
      },
      acme,
    );
    const mia = who(people, "mia");
    expect(placesFor(mia, acme)).toEqual([acme]);
    expect(placesFor(mia, acme, "power.control")).toEqual([games, acme]);
    expect(placesFor(mia, acme, "console.read")).toEqual([acme]);
  });

  it("holds nothing through a role the list does not name", () => {
    const people = peopleAt(
      { roles: [], places: PLACES, memberships: [grant("gus", "project:games", "rol_gone")] },
      games,
    );
    expect(people[0]?.held).toEqual(new Set());
    expect(sectionsAt(people, games)[0]?.people).toHaveLength(1);
  });
});
