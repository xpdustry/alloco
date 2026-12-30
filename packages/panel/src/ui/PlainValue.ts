import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { inSentence } from "./CopyValue.ts";
import { Icon } from "./Icons.ts";

const PlainValueMessage = UiSchema.TaggedEnum({
  MeasuredCut: { cut: Schema.Boolean },
  ToggledFold: {},
});

/** Two lines of 16px show folded. */
const isLong = (box: HTMLElement) =>
  (box.querySelector("[data-slot=value-text]")?.scrollHeight ?? 0) > 33;

/** Against the whole box, so the chevron cannot keep a value cut that fits without it. */
const isCut = (box: HTMLElement) => {
  const line = box.querySelector("[data-slot=value-preview], [data-slot=value-text]");
  if (line === null) return false;
  if (/[\r\n]/u.test(line.textContent ?? "")) return true;
  // `scrollWidth` rounds, and a value cut by a part of a pixel already ends in an ellipsis.
  const text = document.createRange();
  text.selectNodeContents(line);
  return text.getBoundingClientRect().width > box.getBoundingClientRect().width + 0.05;
};

const MeasureCut = Mount.makeStream(
  "MeasurePlainCut",
  { args: { text: Schema.String } },
  (box: HTMLElement, _args, changes) =>
    Stream.callback<ReturnType<typeof PlainValueMessage.MeasuredCut>>((queue) =>
      Effect.gen(function* () {
        const read = () =>
          Queue.offerUnsafe(
            queue,
            PlainValueMessage.MeasuredCut({
              cut: "pressed" in box.dataset ? isLong(box) : isCut(box),
            }),
          );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new ResizeObserver(read);
            observer.observe(box);
            return observer;
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        );
        yield* Stream.runForEach(changes, () => Effect.sync(read));
      }),
    ).pipe(Stream.changesWith((one, other) => one.cut === other.cut)),
);

/** One cut line, or two, over the whole text, which opens below. */
const UnfoldingText = <M>(
  h: Html.H<M>,
  {
    id,
    text,
    open,
    pressed,
  }: {
    readonly id: string;
    readonly text: string;
    readonly open: boolean;
    readonly pressed: boolean;
  },
) =>
  h.span
    .class("value-disclosure", pressed && "[--folded:2rem]")
    .attr("data-open", open ? "true" : undefined)
    .children(
      h.span
        .class(
          "absolute inset-x-0 top-0 select-none",
          pressed
            ? "line-clamp-2 wrap-anywhere whitespace-pre-wrap"
            : "h-4 truncate whitespace-pre",
        )
        .attrs({ "aria-hidden": "true", "data-slot": "value-preview" })
        .children(text),
      h.span
        .class("overflow-hidden wrap-anywhere whitespace-pre-wrap select-text")
        .id(id)
        .attr("data-slot", "value-text")
        .children(text),
    );

const UnfoldButton = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly what: string;
    readonly open: boolean;
    readonly onPress: M;
  },
) =>
  h.button
    .class("value-unfold")
    .attrs({
      type: "button",
      "aria-label": `${options.open ? "Collapse" : "Expand"} ${inSentence(options.what)}`,
      "aria-expanded": `${options.open}`,
      "aria-controls": options.id,
    })
    .on("click", options.onPress)
    .children(
      Icon(
        h,
        "chevronDown",
        cn(
          "size-3.5 duration-200 ease-panel motion-safe:transition-transform",
          options.open && "rotate-180",
        ),
      ),
    );

/** A value to read. One too long for its place is cut, and a chevron shows the rest below it. */
export const PlainValue = Html.component({
  name: "PlainValue",
  props: Schema.Struct({
    text: Schema.String,
    what: Schema.String,
    look: Schema.optionalKey(Schema.String),
    /** Shows two lines, and a press on the text unfolds the rest: for a finger, in place of a chevron. */
    pressed: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ cut: Schema.Boolean, open: Schema.Boolean }),
  message: PlainValueMessage,
}).make({
  init: () => ({ cut: false, open: false }),
  update: {
    MeasuredCut: ($, { cut }) => $.evolve({ cut }),
    ToggledFold: ($) => $.evolve({ open: !$.model.open }),
  },
  view: (h, { cut, open }) => {
    const { text, what, look, pressed = false } = h.props;
    const id = h.id("text");
    return h.span
      .class("inline-flex max-w-full min-w-0 items-start align-middle", pressed && "w-full")
      .attr("data-pressed", pressed ? "" : undefined)
      .onMount(MeasureCut({ text }))
      .children(
        pressed && cut
          ? h.button
              .key("press")
              .class(cn("touch-target plain-value flex-1 rounded-md focus-ring", look))
              .attrs({
                type: "button",
                "data-slot": "plain-value",
                "aria-label": `${open ? "Collapse" : "Expand"} ${inSentence(what)}`,
                "aria-describedby": id,
                "aria-expanded": `${open}`,
              })
              .on("click", PlainValueMessage.ToggledFold())
              .children(UnfoldingText(h, { id, text, open, pressed }))
          : h.span
              .key("read")
              .class(cn("plain-value", look))
              .attr("data-slot", "plain-value")
              .children(
                cut
                  ? UnfoldingText(h, { id, text, open, pressed })
                  : h.span
                      .class(
                        "min-w-0 select-text",
                        pressed
                          ? "block wrap-anywhere whitespace-pre-wrap"
                          : "truncate whitespace-pre",
                      )
                      .id(id)
                      .attr("data-slot", "value-text")
                      .children(text),
              ),
        cut && !pressed
          ? UnfoldButton(h, { id, what, open, onPress: PlainValueMessage.ToggledFold() })
          : null,
      );
  },
});
