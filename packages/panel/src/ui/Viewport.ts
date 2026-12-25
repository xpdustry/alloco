import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { listen } from "../browser/listen.ts";
import { onKeyboard, watchViewport } from "../browser/watchViewport.ts";

export const ShellKind = Schema.Literals(["phone", "desktop"]);
export type ShellKind = typeof ShellKind.Type;

export const readShell = (): ShellKind =>
  document.documentElement.dataset["shell"] === "phone" ? "phone" : "desktop";

const watchShell = (emit: (shell: ShellKind) => void) => {
  const observer = new MutationObserver(() => emit(readShell()));
  observer.observe(document.documentElement, { attributeFilter: ["data-shell"] });
  return () => observer.disconnect();
};

export class Screen extends Context.Service<
  Screen,
  {
    readonly shells: Stream.Stream<ShellKind>;
    readonly keyboards: Stream.Stream<boolean>;
    readonly frame: Stream.Stream<never>;
  }
>()("panel/Screen") {
  static readonly layer = Layer.succeed(Screen, {
    shells: listen(watchShell),
    keyboards: listen(onKeyboard),
    frame: Stream.fromEffectDrain(Effect.sync(watchViewport)),
  });
}

const ViewportMessage = UiSchema.TaggedEnum({
  ChangedShell: { shell: ShellKind },
  ChangedKeyboard: { open: Schema.Boolean },
});

export const Viewport = Html.component({
  name: "Viewport",
  props: Schema.Struct({ initial: ShellKind }),
  model: Schema.Struct({ shell: ShellKind, keyboard: Schema.Boolean }),
  message: ViewportMessage,
  shares: { value: ({ model }) => model },
}).make({
  init: ($) => ({ shell: $.props.initial, keyboard: false }),
  update: {
    ChangedShell: ($, { shell }) => $.evolve({ shell }),
    ChangedKeyboard: ($, { open }) => $.evolve({ keyboard: open }),
  },
  subscriptions: () => [
    Subscription.make("frame", Stream.unwrap(Effect.map(Screen, ({ frame }) => frame))),
    Subscription.make(
      "shell",
      Stream.unwrap(Effect.map(Screen, ({ shells }) => shells)).pipe(
        Stream.map((shell) => ViewportMessage.ChangedShell({ shell })),
      ),
    ),
    Subscription.make(
      "keyboard",
      Stream.unwrap(Effect.map(Screen, ({ keyboards }) => keyboards)).pipe(
        Stream.map((open) => ViewportMessage.ChangedKeyboard({ open })),
      ),
    ),
  ],
  parts: (_, model) => model,
});
