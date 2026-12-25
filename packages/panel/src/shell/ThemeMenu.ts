import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Icon } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { PANEL_THEMES, PanelTheme, PanelThemes, PickTheme } from "../ui/panelTheme.ts";

const ThemeMessage = UiSchema.TaggedEnum({
  Read: { theme: PanelTheme },
  Picked: { value: Schema.String },
});

const isTheme = Schema.is(PanelTheme);

const ThemeMenuNoDeps = Html.component({
  name: "ThemeMenu",
  model: Schema.Struct({ theme: PanelTheme }),
  message: ThemeMessage,
}).make({
  init: () => ({ theme: "obsidian" as const }),
  update: {
    Read: ($, { theme }) => $.set({ theme }),
    Picked: ($, { value }) =>
      isTheme(value)
        ? $.set({ theme: value }).run(PickTheme.make({ theme: value }).pipe(Command.asNoop))
        : $.model,
  },
  subscriptions: () => [
    Subscription.make(
      "theme",
      Stream.unwrap(Effect.map(PanelThemes, ({ current }) => current)).pipe(
        Stream.map((theme) => ThemeMessage.Read({ theme })),
      ),
    ),
  ],
  view: (h, { theme }) =>
    Menu(h, {
      key: "menu",
      props: {
        label: "Theme",
        look: "touch-target relative inline-flex size-7 shrink-0 items-center justify-center rounded-[min(var(--radius-md),12px)] focus-ring transition-colors hover:bg-muted hover:text-foreground aria-expanded:bg-muted pointer-coarse:mx-2 [&_svg]:size-4",
        popup: "w-48",
        entries: PANEL_THEMES.map(({ value, label }) => ({
          value,
          label,
          mark: { theme: value },
          checked: value === theme,
        })),
      },
      onEmit: { Picked: ({ value }) => ThemeMessage.Picked({ value }) },
      slots: { trigger: Icon(h, "palette"), footer: null },
    }),
});

export const ThemeMenu = ThemeMenuNoDeps.pipe(Component.provide(PickTheme.layer));
