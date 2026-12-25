import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/ui";

import { listen } from "../browser/listen.ts";

export const PanelTheme = Schema.Literals(["obsidian", "bissap", "braise", "lagune"]);
export type PanelTheme = typeof PanelTheme.Type;

export const PANEL_THEMES: ReadonlyArray<{ readonly value: PanelTheme; readonly label: string }> = [
  { value: "obsidian", label: "Deep Obsidian" },
  { value: "bissap", label: "Bissap" },
  { value: "braise", label: "Braise" },
  { value: "lagune", label: "Lagune" },
];

/** `boot.js` reads this key before the first paint. */
const KEY = "alloco_theme";

const themeOf = (value: string | null | undefined): PanelTheme =>
  PANEL_THEMES.find((theme) => theme.value === value)?.value ?? "obsidian";

const apply = ({ document }: Window, theme: PanelTheme) => {
  const root = document.documentElement;
  if (theme === "obsidian") root.removeAttribute("data-imprime");
  else root.setAttribute("data-imprime", theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute("content", getComputedStyle(root).getPropertyValue("--background").trim());
};

interface PanelThemesShape {
  readonly current: Stream.Stream<PanelTheme>;
  readonly pick: (theme: PanelTheme) => Effect.Effect<void>;
}

const themesOf = (window: Window): PanelThemesShape => ({
  current: Stream.concat(
    Stream.sync(() => themeOf(window.document.documentElement.dataset["imprime"])),
    listen<PanelTheme>((emit) => {
      const onStorage = ({ key, newValue }: StorageEvent) => {
        if (key !== KEY && key !== null) return;
        const theme = themeOf(newValue);
        apply(window, theme);
        emit(theme);
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    }),
  ),
  pick: (theme) =>
    Effect.sync(() => apply(window, theme)).pipe(
      Effect.andThen(
        Effect.try({
          try: () => window.localStorage.setItem(KEY, theme),
          catch: () => "storage is off" as const,
        }),
      ),
      Effect.ignore,
    ),
});

export const PanelThemes = Context.Reference<PanelThemesShape>("panel/PanelThemes", {
  defaultValue: () => themesOf(globalThis.window),
});

export class PickTheme extends Command.Service<PickTheme>()("panel/PickTheme", {
  args: { theme: PanelTheme },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = PickTheme.toLayer(
    Effect.map(
      PanelThemes,
      ({ pick }) =>
        ({ theme }) =>
          pick(theme),
    ),
  );
}
