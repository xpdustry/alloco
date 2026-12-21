import { describe, expect, it } from "vitest";

import {
  beyondOf,
  countIn,
  droppedFrom,
  GROUP_IDS,
  inView,
  linesOf,
  pickedOn,
  settled,
  stateOf,
  ticked,
  unticked,
} from "./outline.ts";

const everything = () => true;

describe("the permission outline", () => {
  it("ticks what a permission includes, and unticks what needs it", () => {
    const held = ticked(new Set(), "files.write");
    expect([...held].toSorted()).toEqual(["files.read", "files.write"]);
    // Without reading files, editing them would do nothing: both go.
    expect([...unticked(held, "files.read")]).toEqual([]);
    expect([...unticked(held, "files.write")]).toEqual(["files.read"]);
  });

  it("hangs a permission under the one of its group it includes", () => {
    const lines = linesOf(["files"], everything, () => true, "");
    expect(lines.map((line) => [line.id, line.depth])).toEqual([
      ["files", 0],
      ["files.read", 1],
      ["files.write", 2],
      ["backups.manage", 2],
      ["volumes.manage", 1],
      ["volumes.delete", 1],
    ]);
  });

  it("shows a folded group alone, and leaves out a group with nothing listed", () => {
    const lines = linesOf(
      GROUP_IDS,
      (id) => id.startsWith("power."),
      () => false,
      "",
    );
    expect(lines.map((line) => line.id)).toEqual(["power"]);
  });

  it("opens every group to a search, keeping what a match hangs under", () => {
    const lines = linesOf(GROUP_IDS, everything, () => false, "edit files");
    expect(lines.map((line) => line.id)).toEqual(["files", "files.read", "files.write"]);
    expect(linesOf(GROUP_IDS, everything, () => false, "databases").map((line) => line.id)).toEqual(
      ["network", "network.forward"],
    );
  });

  it("counts a group among what it lists, the floor on wherever anything else is held", () => {
    const held = new Set(["power.control"] as const);
    const count = countIn("power", held, everything);
    expect(count).toEqual({ held: 2, total: 3 });
    expect(stateOf(count)).toBe("some");
    expect(stateOf(countIn("power", held, (id) => id === "power.control"))).toBe("on");
    // Under a filter, among the rows it keeps.
    expect(countIn("power", held, everything, "restart")).toEqual({ held: 1, total: 1 });
  });

  it("reads each permission as what it does where it is held, and finds it by that", () => {
    const labels = (scope: string, query = "") =>
      linesOf(["files", "access"], everything, () => true, query, scope).flatMap((line) =>
        line.kind === "permission" ? [line.entry.label] : [],
      );
    expect(labels("node")).toContain("View accounts, members, roles and invites");
    expect(labels("org:org_a")).toContain("View members, roles and invites");
    expect(labels("unit:unt_a")).toContain("Resize and mount its volumes");
    expect(labels("node", "accounts")).toEqual(["View accounts, members, roles and invites"]);
    expect(labels("org:org_a", "accounts")).toEqual([]);
    expect(inView("access", everything, "accounts", "node")).toEqual(["members.read"]);
  });

  it("keeps a floor permission only when nothing else on the place brings it", () => {
    expect([...settled(["status.read"])]).toEqual(["status.read"]);
    expect([...settled(["status.read", "console.read"])]).toEqual(["console.read"]);
    expect([...settled(["status.read"], true)]).toEqual([]);
    expect([...ticked(new Set(["status.read"]), "files.read")]).toEqual(["files.read"]);
    expect([...unticked(new Set(["status.read"]), "status.read")]).toEqual([]);
  });

  it("takes away on untick what only that tick brought, and keeps what was chosen", () => {
    const none = new Set<never>();
    const picked = pickedOn(none, ["backups.manage"], none, true);
    expect([...picked.held].toSorted()).toEqual(["backups.manage", "files.read"]);
    expect([...picked.along]).toEqual(["files.read"]);
    const dropped = droppedFrom(picked.held, ["backups.manage"], picked.along, true);
    expect([...dropped.held]).toEqual([]);
    expect([...dropped.along]).toEqual([]);

    // Held before the tick, it was chosen: it stays.
    const held = new Set(["files.read"] as const);
    const again = pickedOn(held, ["backups.manage"], none, true);
    expect([...again.along]).toEqual([]);
    expect([...droppedFrom(again.held, ["backups.manage"], again.along, true).held]).toEqual([
      "files.read",
    ]);

    // Brought by two ticks, it stays while either is held.
    const both = pickedOn(picked.held, ["files.write"], picked.along, true);
    const one = droppedFrom(both.held, ["backups.manage"], both.along, true);
    expect([...one.held].toSorted()).toEqual(["files.read", "files.write"]);
    // Unticking what a tick needs still unticks the tick.
    expect([...droppedFrom(both.held, ["files.read"], both.along, true).held]).toEqual([]);
  });

  it("names what a permission brings from other groups, among what is listed", () => {
    expect(beyondOf("node.access", everything).map((each) => each.id)).toEqual(["members.read"]);
    expect(beyondOf("backups.manage", everything)).toEqual([]);
    expect(beyondOf("node.access", (id) => id !== "members.read")).toEqual([]);
  });
});
