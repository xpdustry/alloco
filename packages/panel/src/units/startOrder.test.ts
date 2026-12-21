import { describe, expect, it } from "vitest";

import { projectRow, testUnit } from "../test/fixtures.ts";
import {
  foundIn,
  outsideLabel,
  outsideOrder,
  pickedOf,
  pickGroups,
  sameOrder,
  startsBefore,
  toggled,
  toggledGroup,
  waitingOn,
} from "./startOrder.ts";

const server = (id: string, startsAfter: Array<string> = [], project = "games") => ({
  ...testUnit({ id, name: id, startsAfter }),
  project,
});

/** proxy waits for lobby, lobby for db; hub waits for proxy; cache stands alone. */
const servers = [
  server("db", [], "data"),
  server("lobby", ["db"]),
  server("proxy", ["lobby"], "edge"),
  server("hub", ["proxy"]),
  server("cache", [], "data"),
];

describe("start order", () => {
  it("finds every server that waits for one, through others too", () => {
    expect([...waitingOn(servers, "db")].toSorted()).toEqual(["hub", "lobby", "proxy"]);
    expect([...waitingOn(servers, "hub")]).toEqual([]);
  });

  it("survives a loop already on the node", () => {
    const looped = [server("a", ["b"]), server("b", ["a"])];
    expect([...waitingOn(looped, "a")]).toEqual(["b"]);
  });

  it("lists who starts before a server: those naming it directly", () => {
    expect(startsBefore(servers, "lobby").map((each) => each.id)).toEqual(["proxy"]);
    expect(startsBefore(servers, "cache")).toEqual([]);
  });

  it("toggles a pick and compares orders whatever their sequence", () => {
    expect(toggled(["db"], "cache")).toEqual(["db", "cache"]);
    expect(toggled(["db", "cache"], "db")).toEqual(["cache"]);
    expect(sameOrder(["db", "cache"], ["cache", "db"])).toBe(true);
    expect(sameOrder(["db"], ["db", "cache"])).toBe(false);
  });

  it("keeps a server outside the organisation's list in the editor, so it can be unchecked", () => {
    const unit = { id: "lobby", startsAfter: ["db", "auth", "gone", "lobby"] };
    expect(outsideOrder(servers, unit)).toEqual(["auth", "gone"]);
    expect(outsideOrder(servers, { id: "hub", startsAfter: ["proxy"] })).toEqual([]);
    expect(outsideLabel("auth", "Auth")).toBe("Auth");
    expect(outsideLabel("gone", undefined)).toBe("Shared or unavailable server (gone)");
  });
});

const rows = [
  projectRow("data", [server("cache"), server("db")]),
  projectRow("edge", [server("proxy", ["lobby"])]),
  projectRow("games", [server("hub", ["proxy"]), server("lobby", ["db"])]),
];
const shared = [{ id: "auth", name: "keycloak", from: "Friends" }];
const lobby = { id: "lobby", name: "lobby" };

describe("the servers to pick from", () => {
  const groups = pickGroups({ rows, unit: lobby, shared, keep: ["db", "gone"] });
  const group = (id: string) => {
    const found = groups.find((each) => each.id === id);
    if (found === undefined) throw new Error(`no group ${id}`);
    return found;
  };

  it("leaves out the server edited, blocks those waiting for it, and sets others' apart", () => {
    expect(
      groups.map((each) => [each.name, each.servers.map(({ id, blocked }) => [id, blocked])]),
    ).toEqual([
      [
        "data",
        [
          ["cache", null],
          ["db", null],
        ],
      ],
      ["edge", [["proxy", "Already waits for lobby"]]],
      ["games", [["hub", "Already waits for lobby"]]],
      [
        "Shared with this organisation",
        [
          ["gone", null],
          ["auth", null],
        ],
      ],
    ]);
  });

  it("finds all of a project named, else the servers named under theirs", () => {
    const found = (search: string) =>
      foundIn(groups, search).map((each) => [each.id, each.servers.map(({ id }) => id)]);
    expect(found("DATA")).toEqual([["data", ["cache", "db"]]]);
    expect(found("cac")).toEqual([["data", ["cache"]]]);
    expect(found("data db")).toEqual([["data", ["db"]]]);
    expect(found("friends")).toEqual([["shared", ["auth"]]]);
    expect(found("nothing")).toEqual([]);
    expect(foundIn(groups, " ")).toBe(groups);
  });

  it("picks and clears a project's servers, never a blocked one", () => {
    const data = group("data");
    expect(pickedOf(data, ["db"])).toEqual({ count: 1, all: false, some: true, none: false });
    expect(toggledGroup(["auth", "db"], data)).toEqual(["auth", "cache", "db"]);
    expect(pickedOf(data, ["cache", "db"])).toMatchObject({ all: true, some: false });
    expect(toggledGroup(["auth", "cache", "db"], data)).toEqual(["auth"]);
    expect(pickedOf(group("edge"), [])).toMatchObject({ all: false, none: true });
    expect(toggledGroup([], group("edge"))).toEqual([]);
    // A loop saved already can be taken out.
    expect(toggledGroup(["proxy"], group("edge"))).toEqual([]);
  });
});
