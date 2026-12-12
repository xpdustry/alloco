import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  mountEdit,
  moveEdit,
  moveProblem,
  readOnlyEdit,
  targetProblem,
  unmountEdit,
  volumeRows,
  withMountTarget,
  withoutMount,
} from "./mounts.ts";

type Volume = Schemas["Volume"];
type UnitMount = Schemas["UnitMount"];

const volume = (id: string, name: string): Volume => ({
  id,
  projectId: "prj_1",
  name,
  capBytes: 1024,
  ownerUid: 1000,
  ownerGid: 1000,
  shareGroupGid: null,
  backupPolicyId: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
});

const mount = (volumeId: string, target: string, readOnly = false): UnitMount => ({
  volumeId,
  volumeName: volumeId,
  target,
  readOnly,
});

const current = [mount("vol_a", "/data"), mount("vol_b", "/logs", true)];

describe("mount paths", () => {
  it("must be absolute, free on the server, and new when moving", () => {
    expect(targetProblem("extra", current)).toBe("Mount path must start with /.");
    expect(targetProblem("/data/", current)).toBe(
      "Another volume is already mounted at this path.",
    );
    expect(targetProblem("/extra", current)).toBeNull();
    expect(moveProblem("/data/", "/data", current)).toBe(
      "Enter a different path from the current one.",
    );
    expect(moveProblem(" /world/ ", "/data", current)).toBeNull();
  });
});

describe("mount edits", () => {
  const data = volume("vol_a", "world");

  it("sends the whole list with the new mount at a clean path", () => {
    expect(
      mountEdit(volume("vol_c", "extra"), current, { target: "/extra/", readOnly: true }),
    ).toEqual({
      title: "Mount extra at /extra",
      mounts: [
        { volumeId: "vol_a", target: "/data" },
        { volumeId: "vol_b", target: "/logs", readOnly: true },
        { volumeId: "vol_c", target: "/extra", readOnly: true },
      ],
    });
  });

  it("names the read-only flip by where it goes, and goes there whatever it was", () => {
    expect(readOnlyEdit(data, true, current)).toMatchObject({
      title: "Make world read-only",
      mounts: [{ volumeId: "vol_a", readOnly: true }, { volumeId: "vol_b" }],
    });
    // Flipped by someone else meanwhile: saving again leaves it as asked, not back.
    const flipped = [mount("vol_a", "/data", true), mount("vol_b", "/logs", true)];
    expect(readOnlyEdit(data, true, flipped).mounts[0]).toEqual({
      volumeId: "vol_a",
      target: "/data",
      readOnly: true,
    });
    expect(readOnlyEdit(data, false, current).title).toBe("Make world writable");
  });

  it("drops one volume's mount", () => {
    expect(withoutMount(current, "vol_a")).toEqual([
      { volumeId: "vol_b", target: "/logs", readOnly: true },
    ]);
    expect(unmountEdit(data, current)).toMatchObject({
      title: "Unmount world",
      mounts: [{ volumeId: "vol_b" }],
    });
  });

  it("moves only that mount's path, keeping read-only", () => {
    expect(withMountTarget(current, "vol_b", "/var/log/")).toEqual([
      { volumeId: "vol_a", target: "/data" },
      { volumeId: "vol_b", target: "/var/log", readOnly: true },
    ]);
    expect(moveEdit({ id: "vol_a", name: "world" }, current, "/world")).toEqual({
      title: "Move world to /world",
      mounts: [
        { volumeId: "vol_a", target: "/world" },
        { volumeId: "vol_b", target: "/logs", readOnly: true },
      ],
    });
  });
});

describe("volume rows", () => {
  const paper = { unitId: "a", unitName: "paper", target: "/data", readOnly: false };
  const lobby = { unitId: "b", unitName: "lobby", target: "/srv/maps", readOnly: true };
  const shared = { ...volume("shared", "world"), mounters: [paper, lobby] };
  const list = [shared, volume("unused", "old-world")];

  it("finds unused volumes by name and brings the matching mount forward on shared volumes", () => {
    expect(volumeRows(list, undefined, "WORLD").rows.map(({ volume }) => volume.id)).toEqual([
      "shared",
      "unused",
    ]);
    for (const search of [" LOBBY ", "/srv"]) {
      const result = volumeRows(list, undefined, search);
      expect(result.count).toBe(2);
      expect(result.rows.map(({ mounter }) => mounter)).toEqual([lobby]);
    }
    expect(volumeRows(list, undefined, "").rows[0]?.mounter).toEqual(paper);
  });

  it("only searches this server's mounts and reflects pending path and access changes", () => {
    const changed = mount("shared", "/new", true);
    const server = { id: "a", mounts: [changed] };
    const updated = { ...paper, target: changed.target, readOnly: true };
    expect(volumeRows(list, server, "/new")).toEqual({
      count: 1,
      rows: [{ volume: shared, mounter: updated, mount: changed }],
    });
    for (const search of ["/data", "/srv", "lobby", "old-world"]) {
      expect(volumeRows(list, server, search)).toEqual({ count: 1, rows: [] });
    }
  });

  it("can show a mount from the project without offering edits until the server configuration agrees", () => {
    const { rows } = volumeRows(list, { id: "b", mounts: [] }, "");
    expect(rows).toEqual([{ volume: shared, mounter: lobby, mount: undefined }]);
  });
});
