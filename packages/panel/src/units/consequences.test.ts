import { describe, expect, it } from "vitest";

import { deleteWords, otherWriters, recipeRunWords } from "./consequences.ts";

const mount = (volumeId: string, volumeName: string, readOnly = false) => ({
  volumeId,
  volumeName,
  target: `/${volumeName}`,
  readOnly,
});

const paper = {
  id: "unt_paper",
  name: "paper",
  observedState: "running" as const,
  setup: null,
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
    mounts: [mount("vol_world", "world"), mount("vol_maps", "maps", true)],
  },
};

const mounter = (unitId: string, unitName: string, readOnly = false) => ({
  unitId,
  unitName,
  target: "/data",
  readOnly,
});

const volumes = [
  { id: "vol_world", mounters: [mounter("unt_paper", "paper"), mounter("unt_lobby", "lobby")] },
  // Read-only here: whoever writes to it keeps running.
  {
    id: "vol_maps",
    mounters: [mounter("unt_paper", "paper", true), mounter("unt_editor", "editor")],
  },
  { id: "vol_logs", mounters: [mounter("unt_other", "other")] },
];

describe("a recipe run's consequences", () => {
  it("stops only the other writers of what it writes to", () => {
    expect(otherWriters(paper, volumes)).toEqual(["lobby"]);
  });

  it("says who stops, what is backed up and what is wiped, in order", () => {
    expect(recipeRunWords("reinstall", paper, volumes)).toEqual([
      "paper and lobby are stopped during maintenance. lobby writes to shared volumes.",
      "Creates and verifies a safety backup of world first.",
      "Wipes the paths listed by the recipe from world, then reinstalls.",
      "Previously running servers restart after success.",
    ]);
  });

  it("stops nobody when the server is stopped and writes alone", () => {
    const stopped = { ...paper, observedState: "stopped" as const };
    expect(recipeRunWords("update", stopped, [])).toEqual([
      "Creates and verifies a safety backup of world first.",
      "Runs the recipe’s update steps (install steps by default).",
      "Previously running servers restart after success.",
    ]);
  });
});

describe("a delete's consequences", () => {
  it("names what goes and the volumes that stay", () => {
    expect(deleteWords(paper)).toEqual([
      "paper stops.",
      "Deletes its ports, domains, variables and managed file settings.",
      "world and maps are preserved with their data and backups.",
    ]);
  });

  it("does not promise the volumes of a server whose setup failed", () => {
    const setup = { operationId: "op_1", state: "failed" as const, error: null, at: "" };
    const words = deleteWords({ ...paper, setup });
    expect(words.join(" ")).not.toContain("preserved");
    expect(words).toContainEqual(expect.stringContaining("volumes made for it are deleted too"));
  });
});
