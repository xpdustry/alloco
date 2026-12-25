import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Pills, ValueRow } from "../ui/FormRows.ts";
import { PANEL_THEMES, PanelTheme, PanelThemes, PickTheme } from "../ui/panelTheme.ts";
import { TitledGroup } from "./shared/TitledGroup.ts";

const AppearanceMessage = UiSchema.TaggedEnum({
  LearnedTheme: { theme: PanelTheme },
  PickedTheme: { value: Schema.String },
});

const AppearanceSectionNoDeps = Html.component({
  name: "AppearanceSection",
  model: Schema.Struct({ theme: PanelTheme }),
  message: AppearanceMessage,
}).make({
  init: () => ({ theme: "obsidian" as const }),
  update: {
    LearnedTheme: ($, { theme }) => $.evolve({ theme }),
    PickedTheme: ($, { value }) => {
      const picked = PANEL_THEMES.find((theme) => theme.value === value);
      return picked === undefined
        ? $.model
        : $.evolve({ theme: picked.value }).run(
            PickTheme.make({ theme: picked.value }).pipe(Command.asNoop),
          );
    },
  },
  subscriptions: () => [
    Subscription.make(
      "theme",
      Stream.unwrap(Effect.map(PanelThemes, ({ current }) => current)).pipe(
        Stream.map((theme) => AppearanceMessage.LearnedTheme({ theme })),
      ),
    ),
  ],
  view: (h, { theme }) =>
    TitledGroup(h, {
      id: h.id("appearance"),
      icon: "palette",
      title: "Appearance",
      children: [
        ValueRow(h, {
          key: "theme",
          label: "Theme",
          description: "Remembered in this browser.",
          children: [
            Pills(h, {
              key: "themes",
              label: "Theme",
              value: theme,
              stretched: true,
              items: PANEL_THEMES.map((each) => ({ ...each, swatch: each.value })),
              onPick: (value) => AppearanceMessage.PickedTheme({ value }),
            }),
          ],
        }),
      ],
    }),
});

export const AppearanceSection = AppearanceSectionNoDeps.pipe(Component.provide(PickTheme.layer));
