import { layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { PanelTest } from "../api/TestPanel.ts";
import { ResourceSlider } from "./ResourceSlider.ts";
import { MEMORY_STOPS } from "./sliderStops.ts";

const Message = UiSchema.TaggedEnum({ Changed: { value: Schema.String } });

const MemorySlider = Html.component({
  name: "MemorySlider",
  props: Schema.Struct({ value: Schema.String, available: Schema.Finite }),
  model: Schema.Struct({}),
  message: Message,
}).make({
  init: () => ({}),
  update: { Changed: ($) => $.model },
  view: (h) =>
    ResourceSlider(h, {
      key: "memory",
      label: "Memory",
      unit: "GiB",
      stops: MEMORY_STOPS,
      value: h.props.value,
      available: h.props.available,
      disabled: false,
      onChange: (value) => Message.Changed({ value }),
    }),
});

layer(PanelTest, { buildPerTest: true })("ResourceSlider", (it) => {
  it.effect("treats 4-decimal GiB text for 800 MiB as within an 800 MiB budget", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(MemorySlider, {
        value: "0.7813",
        available: 800 / 1024,
      });
      yield* play
        .expect(Locator.text("Exceeds the 800 MiB remaining in the budget."))
        .toHaveCount(0);
      yield* play
        .expect(HtmlLocator.role("spinbutton", { name: "Memory" }))
        .toHaveAttribute("data-valid", "");
      yield* play
        .expect(Locator.attr("data-slot", "resource-thumb"))
        .toHaveAttribute("class", /border-primary/u);
    }),
  );

  it.effect("warns and shows overrun when rounded MiB exceeds the remaining budget", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(MemorySlider, {
        value: "0.7818",
        available: 800 / 1024,
      });
      yield* play
        .expect(Locator.text("Exceeds the 800 MiB remaining in the budget."))
        .toHaveCount(1);
      yield* play
        .expect(HtmlLocator.role("spinbutton", { name: "Memory" }))
        .toHaveAttribute("aria-invalid", "true");
      yield* play
        .expect(Locator.attr("data-slot", "resource-thumb"))
        .toHaveAttribute("class", /border-destructive/u);
    }),
  );
});
