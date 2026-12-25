import { assert, describe, it } from "vitest";

import { closed, FLOOR, type PermissionId, sorted } from "./Permissions.ts";
import {
  covers,
  type Grant,
  heldOn,
  holds,
  holdsThroughout,
  type Place,
  sees,
  touches,
} from "./PermissionScopes.ts";

const NODE: Place = { kind: "node" };
const acme: Place = { kind: "org", org: "acme" };
const games: Place = { kind: "project", org: "acme", project: "games" };
const web: Place = { kind: "project", org: "acme", project: "web" };
const paper: Place = { kind: "unit", org: "acme", project: "games", unit: "paper" };
const lobby: Place = { kind: "unit", org: "acme", project: "games", unit: "lobby" };
const vetted: Place = { kind: "org", org: "vetted" };

const grant = (place: Place, permissions: ReadonlyArray<PermissionId>): Grant => ({
  place,
  permissions: closed(permissions),
});

const withFloor = (ids: ReadonlyArray<PermissionId>) => sorted([...FLOOR, ...closed(ids)]);

describe("PermissionScopes", () => {
  it("nests the node, an organisation, its projects and their servers", () => {
    assert.isTrue(covers(NODE, paper));
    assert.isTrue(covers(acme, paper));
    assert.isTrue(covers(games, paper));
    assert.isTrue(covers(paper, paper));
    assert.isFalse(covers(web, paper));
    assert.isFalse(covers(paper, games));
    assert.isFalse(covers(vetted, paper));
    assert.isTrue(touches(paper, acme));
    assert.isFalse(touches(lobby, paper));
  });

  it("holds what every grant on the place or above it holds, with the floor", () => {
    const grants = [grant(acme, ["console.read"]), grant(games, ["files.write"])];
    assert.deepStrictEqual(heldOn(grants, paper), withFloor(["console.read", "files.write"]));
    assert.deepStrictEqual(heldOn(grants, web), withFloor(["console.read"]));
    assert.deepStrictEqual(heldOn(grants, acme), withFloor(["console.read"]));
  });

  it("gives only the floor where all is held on a part inside", () => {
    const grants = [grant(paper, ["console.exec"])];
    assert.deepStrictEqual(heldOn(grants, games), FLOOR);
    assert.deepStrictEqual(heldOn(grants, acme), FLOOR);
    assert.deepStrictEqual(heldOn(grants, lobby), []);
    assert.isTrue(sees(grants, acme));
    assert.isFalse(sees(grants, lobby));
  });

  it("holds a floor throughout a place only through a grant on it or above", () => {
    const grants = [grant(paper, ["console.exec"])];
    assert.isTrue(holds(grants, "status.read", games), "it sees the project");
    assert.isFalse(holdsThroughout(grants, "status.read", games), "not its other servers");
    assert.isTrue(holdsThroughout(grants, "status.read", paper));
    assert.isTrue(holdsThroughout([grant(acme, ["files.read"])], "status.read", paper));
    assert.isTrue(holdsThroughout(grants, "console.read", paper), "the rest as holds has it");
    assert.isFalse(holdsThroughout(grants, "console.read", games));
  });

  it("gives the node no floor, and a permission of the node only on the node", () => {
    assert.deepStrictEqual(heldOn([grant(paper, ["console.read"])], NODE), []);
    const admin = [grant(NODE, ["node.read", "console.read"])];
    assert.deepStrictEqual(heldOn(admin, NODE), withFloor(["node.read", "console.read"]));
    assert.deepStrictEqual(heldOn(admin, paper), withFloor(["console.read"]));
  });

  it("holds a permission only through a grant on its reach or above", () => {
    const owner = [grant(paper, ["projects.manage", "servers.create", "console.read"])];
    assert.deepStrictEqual(heldOn(owner, paper), withFloor(["console.read"]));
    assert.isFalse(holds(owner, "projects.manage", paper));
    assert.isFalse(holds(owner, "servers.create", paper));
    const above = [grant(acme, ["projects.manage", "servers.create"])];
    assert.isTrue(holds(above, "projects.manage", paper));
    assert.deepStrictEqual(heldOn(above, games), withFloor(["servers.create"]));
    assert.deepStrictEqual(heldOn(above, acme), withFloor(["servers.create", "projects.manage"]));
  });

  it("holds nothing through a grant elsewhere", () => {
    assert.deepStrictEqual(heldOn([grant(vetted, ["console.read"])], paper), []);
  });
});
