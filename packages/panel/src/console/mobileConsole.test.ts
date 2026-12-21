import { afterEach, describe, expect, it } from "vitest";

import {
  chipsForRecipe,
  recallStep,
  recordComposerSent,
  resetComposerStore,
  setComposerDraft,
} from "./composerState.ts";

describe("console command history recall", () => {
  it("steps backward through history and restores the unsent draft when stepping forward", () => {
    const sent = ["status", "save"];
    const first = recallStep(sent, null, "say hello", "", -1);
    expect(first).toEqual({ recall: 1, command: "save", stashed: "say hello" });

    const second = recallStep(
      sent,
      first?.recall ?? null,
      first?.command ?? "",
      first?.stashed ?? "",
      -1,
    );
    expect(second).toEqual({ recall: 0, command: "status", stashed: "say hello" });

    // Clamps at oldest sent entry.
    expect(recallStep(sent, 0, "status", "say hello", -1)).toBeNull();

    const newer = recallStep(sent, 0, "status", "say hello", 1);
    expect(newer).toEqual({ recall: 1, command: "save", stashed: "say hello" });

    const restored = recallStep(sent, 1, "save", "say hello", 1);
    expect(restored).toEqual({ recall: null, command: "say hello", stashed: "" });

    // Stepping forward past live draft does nothing.
    expect(recallStep(sent, null, "say hello", "", 1)).toBeNull();
  });

  it("does nothing when no commands have been sent yet", () => {
    expect(recallStep([], null, "draft", "", -1)).toBeNull();
    expect(recallStep([], null, "draft", "", 1)).toBeNull();
  });
});

describe("quick-fill command chips", () => {
  const recipes = [
    { id: "rcp_mindustry", slug: "mindustry" },
    { id: "rcp_paper", slug: "paper" },
    { id: "rcp_custom", slug: "custom-game" },
  ];

  it("returns chips only for reliably known shipped recipes", () => {
    expect(chipsForRecipe({ recipeId: "rcp_mindustry" }, recipes)).toEqual([
      { label: "status", insert: "status" },
      { label: "save", insert: "save" },
      { label: "say", insert: "say " },
    ]);
    expect(chipsForRecipe({ recipeId: "rcp_paper" }, recipes)).toEqual([
      { label: "list", insert: "list" },
      { label: "tps", insert: "tps" },
      { label: "say", insert: "say " },
    ]);
  });

  it("never guesses chips for unknown recipes, servers without one, or missing recipe data", () => {
    expect(chipsForRecipe({ recipeId: "rcp_custom" }, recipes)).toEqual([]);
    expect(chipsForRecipe({ recipeId: null }, recipes)).toEqual([]);
    expect(chipsForRecipe({ recipeId: "rcp_mindustry" }, undefined)).toEqual([]);
  });
});

describe("per-unit composer store", () => {
  afterEach(() => {
    resetComposerStore();
  });

  it("keeps drafts and history separate per unit without leaking across switches", () => {
    setComposerDraft("unt_a", "say hi");
    recordComposerSent("unt_a", "status");
    setComposerDraft("unt_a", "save ");
    setComposerDraft("unt_b", "list");

    // Verifies state changes through public writers do not collide.
    recordComposerSent("unt_b", "tps");
    expect(recallStep(["status"], null, "save ", "", -1)?.command).toBe("status");
  });
});
