import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

const KEPT = 5;
/** Several views of one thing, such as two badges of a server, report the same change at once. */
const REPEAT_MS = 1000;

export class Announcements extends Context.Service<
  Announcements,
  {
    readonly said: Stream.Stream<string>;
    readonly say: (text: string) => Effect.Effect<void>;
  }
>()("panel/Announcements") {
  static readonly layer = Layer.effect(
    Announcements,
    Effect.gen(function* () {
      const said = yield* PubSub.unbounded<string>();
      const last = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      return Announcements.of({
        said: Stream.fromPubSub(said),
        say: Effect.fn("Announcements.say")(function* (text) {
          const now = yield* Clock.currentTimeMillis;
          const recent = [...(yield* Ref.get(last))].filter(([, at]) => now - at < REPEAT_MS);
          if (recent.some(([each]) => each === text)) return;
          yield* Ref.set(last, new Map([...recent, [text, now]]));
          yield* PubSub.publish(said, text);
        }),
      });
    }),
  );
}

/** Reads a text out politely through the shell's one live region. */
export class Announce extends Command.Service<Announce>()("panel/Announce", {
  args: { text: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = Announce.toLayer(
    Effect.map(
      Announcements,
      ({ say }) =>
        ({ text }) =>
          say(text),
    ),
  );
}

const AnnouncerMessage = UiSchema.TaggedEnum({ Said: { text: Schema.String } });

export const Announcer = Html.component({
  name: "Announcer",
  model: Schema.Struct({
    next: Schema.Int,
    said: Schema.Array(Schema.Struct({ id: Schema.Int, text: Schema.String })),
  }),
  message: AnnouncerMessage,
}).make({
  init: () => ({ next: 0, said: [] }),
  update: {
    Said: ($, { text }) =>
      $.set({
        next: $.model.next + 1,
        said: [...$.model.said.slice(1 - KEPT), { id: $.model.next, text }],
      }),
  },
  subscriptions: () => [
    Subscription.make(
      "said",
      Stream.unwrap(Effect.map(Announcements, ({ said }) => said)).pipe(
        Stream.map((text) => AnnouncerMessage.Said({ text })),
      ),
    ),
  ],
  view: (h, { said }) =>
    h.div
      .class("sr-only")
      .attr("aria-live", "polite")
      .children(said.map(({ id, text }) => h.p.key(`${id}`).children(text))),
});
