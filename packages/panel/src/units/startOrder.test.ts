import { describe, expect, it } from "vitest";

import {
  choicesFor,
  outsideChoices,
  outsideLabel,
  outsideOrder,
  sameOrder,
  startsBefore,
  toggled,
  waitingOn,
  type OrderedServer,
} from "./startOrder.ts";

const server = (
  id: string,
  startsAfter: ReadonlyArray<string> = [],
  project = "games",
): OrderedServer => ({ id, name: id, project, startsAfter });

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

  it("offers every other server by project, marking the ones that would loop", () => {
    expect(choicesFor(servers, "lobby").map((choice) => [choice.server.id, choice.loops])).toEqual([
      ["cache", false],
      ["db", false],
      ["proxy", true],
      ["hub", true],
    ]);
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
    expect(toggled(unit.startsAfter, "auth")).toEqual(["db", "gone", "lobby"]);
  });

  it("offers the servers shared with the organisation, each once, beside its own", () => {
    const shared = ["auth", "db", "lobby"];
    const unit = { id: "lobby", startsAfter: ["db", "auth", "gone"] };
    expect(outsideChoices(servers, unit, shared)).toEqual(["auth", "gone"]);
    expect(outsideChoices(servers, { id: "hub", startsAfter: [] }, shared)).toEqual(["auth"]);
    expect(outsideLabel("auth", undefined, true)).toBe("Shared server (auth)");
    expect(outsideLabel("auth", "Auth", true)).toBe("Auth");
  });
});
