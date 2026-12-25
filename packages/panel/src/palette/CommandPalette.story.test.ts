import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlScene } from "effect/ui/html/testing";

import { CommandPalette } from "./CommandPalette.ts";
import type { CommandPaletteItem } from "./CommandPaletteItem.ts";
import { matchItems } from "./matchItems.ts";

const items: ReadonlyArray<CommandPaletteItem> = [
  { id: "lobby", group: "Servers", label: "lobby", icon: "server", detail: "Survival" },
  { id: "survival-eu", group: "Servers", label: "survival-eu", icon: "server", detail: "Games" },
  { id: "survival", group: "Projects", label: "Survival", icon: "folder" },
  { id: "xpdustry", group: "Organisations", label: "Xpdustry", icon: "blocks" },
  { id: "tokens", group: "Pages", label: "Open tokens", icon: "key", keywords: "api access" },
];

const found = (query: string) =>
  matchItems(items, query).flatMap((group) => group.items.map(({ id }) => id));

const palette = (open: boolean) => HtmlScene.make(CommandPalette, { open, items, loading: false });

const shortcut = { key: "k", ctrl: true };

describe("matchItems", () => {
  it("keeps every item in its given order without a query", () => {
    assert.deepStrictEqual(
      found("  "),
      items.map(({ id }) => id),
    );
  });

  it("puts an exact label before a longer one, and labels before details", () => {
    assert.deepStrictEqual(found("survival"), ["survival", "survival-eu", "lobby"]);
  });

  it("needs every word, in any order and any field", () => {
    assert.deepStrictEqual(found("games surv"), ["survival-eu"]);
    assert.deepStrictEqual(found("API open"), ["tokens"]);
    assert.isEmpty(found("lobby games"));
  });

  it("finds letters in order when they are apart", () => {
    assert.deepStrictEqual(found("sveu"), ["survival-eu", "lobby"]);
    assert.isEmpty(found("uevz"));
  });

  it("finds letters spread over a label and what is beside it", () => {
    assert.deepStrictEqual(found("lbsvv"), ["lobby"]);
    assert.deepStrictEqual(found("tkapi"), ["tokens"]);
  });
});

describe("CommandPalette", () => {
  it.effect("asks to open on Ctrl+K and Cmd+K, also from a field or with Caps Lock on", () =>
    Effect.gen(function* () {
      const scene = yield* palette(false);
      const asked = { _tag: "RequestedOpen" } as const;
      scene.fireDocument("keydown", shortcut).expectDefaultPrevented().emitted(asked);
      scene.fireDocument("keydown", { key: "k", meta: true, editable: true }).emitted(asked);
      scene.fireDocument("keydown", { key: "K", ctrl: true }).emitted(asked);
    }),
  );

  it.effect("asks to close on the same keys while it is open", () =>
    Effect.gen(function* () {
      const scene = yield* palette(true);
      scene.fireDocument("keydown", { ...shortcut, modal: true });
      scene.emitted({ _tag: "RequestedClose" });
    }),
  );

  it.effect("keeps a held shortcut from the browser and does not flicker", () =>
    Effect.gen(function* () {
      const scene = yield* palette(false);
      scene.fireDocument("keydown", { ...shortcut, repeat: true }).expectDefaultPrevented();
    }),
  );
});
