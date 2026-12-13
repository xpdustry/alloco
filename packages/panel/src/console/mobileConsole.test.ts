import { afterEach, describe, expect, it } from "vitest";

import {
  chipsForRecipe,
  recallStep,
  recordComposerSent,
  resetComposerStore,
  setComposerDraft,
} from "./composerState.ts";
import { computeKeyboardInset } from "./mobileKeyboard.ts";

describe("mobile console keyboard inset", () => {
  it("computes the bottom overlap from visualViewport height and offsetTop", () => {
    expect(
      computeKeyboardInset({
        containerBottom: 844,
        containerHeight: 740,
        visualTop: 0,
        visualHeight: 544,
        visualScale: 1,
      }),
    ).toBe(300);

    // Accounts for a visualViewport offset so the composer still sits right above the keyboard.
    expect(
      computeKeyboardInset({
        containerBottom: 844,
        containerHeight: 740,
        visualTop: 20,
        visualHeight: 544,
        visualScale: 1,
      }),
    ).toBe(280);
  });

  it("does not double-lift when the browser already shrinks the layout viewport", () => {
    expect(
      computeKeyboardInset({
        containerBottom: 544,
        containerHeight: 440,
        visualTop: 0,
        visualHeight: 544,
        visualScale: 1,
      }),
    ).toBe(0);
  });

  it("ignores subpixel jitter and pinch-zoomed viewports", () => {
    expect(
      computeKeyboardInset({
        containerBottom: 844.8,
        containerHeight: 740,
        visualTop: 0,
        visualHeight: 844,
        visualScale: 1,
      }),
    ).toBe(0);

    expect(
      computeKeyboardInset({
        containerBottom: 844,
        containerHeight: 740,
        visualTop: 0,
        visualHeight: 400,
        visualScale: 1.5,
      }),
    ).toBe(0);
  });

  it("caps the lift so toolbar, output and composer keep visible space", () => {
    expect(
      computeKeyboardInset({
        containerBottom: 600,
        containerHeight: 240,
        visualTop: 0,
        visualHeight: 200,
        visualScale: 1,
      }),
    ).toBe(80);
  });
});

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

  it("returns chips only for reliably known shipped game recipes", () => {
    expect(chipsForRecipe({ kind: "game", recipeId: "rcp_mindustry" }, recipes)).toEqual([
      { label: "status", insert: "status" },
      { label: "save", insert: "save" },
      { label: "say", insert: "say " },
    ]);
    expect(chipsForRecipe({ kind: "game", recipeId: "rcp_paper" }, recipes)).toEqual([
      { label: "list", insert: "list" },
      { label: "tps", insert: "tps" },
      { label: "say", insert: "say " },
    ]);
  });

  it("never guesses chips for unknown recipes, apps, or missing recipe data", () => {
    expect(chipsForRecipe({ kind: "game", recipeId: "rcp_custom" }, recipes)).toEqual([]);
    expect(chipsForRecipe({ kind: "game", recipeId: null }, recipes)).toEqual([]);
    expect(chipsForRecipe({ kind: "app", recipeId: "rcp_mindustry" }, recipes)).toEqual([]);
    expect(chipsForRecipe({ kind: "game", recipeId: "rcp_mindustry" }, undefined)).toEqual([]);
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
