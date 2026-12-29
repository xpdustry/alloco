import { assert, describe, it } from "vitest";

import { closed, FLOOR, type PermissionId, sorted } from "./Permissions.ts";
import { type Grant, heldOn, holds, holdsThroughout, type Place } from "./PermissionScopes.ts";

const NODE: Place = { kind: "node" };
const acme: Place = { kind: "org", org: "acme" };
const games: Place = { kind: "project", org: "acme", project: "games" };
const web: Place = { kind: "project", org: "acme", project: "web" };
const paper: Place = { kind: "unit", org: "acme", project: "games", unit: "paper" };

const grant = (place: Place, permissions: ReadonlyArray<PermissionId>): Grant => ({
  place,
  permissions: closed(permissions),
});

const withFloor = (ids: ReadonlyArray<PermissionId>) => sorted([...FLOOR, ...closed(ids)]);

describe("PermissionScopes", () => {
  it("holds what every grant on the place or above it holds, with the floor", () => {
    const grants = [grant(acme, ["console.read"]), grant(games, ["files.write"])];
    assert.deepStrictEqual(heldOn(grants, paper), withFloor(["console.read", "files.write"]));
    assert.deepStrictEqual(heldOn(grants, web), withFloor(["console.read"]));
    assert.deepStrictEqual(heldOn(grants, acme), withFloor(["console.read"]));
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
});
