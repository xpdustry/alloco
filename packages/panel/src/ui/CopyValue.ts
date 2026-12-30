import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider, Tooltip } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { Icon, IconName } from "./Icons.ts";
import { notice } from "./notices.ts";
import { TOOLTIP } from "./popupLook.ts";

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: { textId: Schema.String },
  SucceededCopy: { text: Schema.String },
  FailedCopy: { textId: Schema.String },
  ElapsedCopied: { text: Schema.String },
  MeasuredCut: { cut: Schema.Boolean },
  RequestedTip: { open: Schema.Boolean },
});

const WriteClipboard = Command.make(
  "WriteClipboard",
  { args: { text: Schema.String, textId: Schema.String } },
  ({ text, textId }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(text),
      catch: () => CopyMessage.FailedCopy({ textId }),
    }).pipe(Effect.as(CopyMessage.SucceededCopy({ text })), Effect.catch(Effect.succeed)),
);

export const inSentence = (what: string) =>
  /^\p{Lu}\p{Ll}/u.test(what) ? what.charAt(0).toLowerCase() + what.slice(1) : what;

/** For menu entries that name what they copy. Show a value with `CopyValue`. */
export const CopyText = Command.make(
  "CopyText",
  { args: { text: Schema.Redacted(Schema.String) } },
  ({ text }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(Redacted.value(text)),
      catch: () => "refused" as const,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
);

/** `text` is for a value that shows nowhere else: it stays until a person has copied it. */
export const copiedNotice = (what: string, copied: boolean, text?: string) => {
  if (copied) return notice("success", `${what} copied`);
  if (text === undefined)
    return notice(
      "danger",
      "Could not copy to clipboard",
      `Copy the ${inSentence(what)} manually.`,
    );
  const { _tag, toast } = notice("danger", `Could not copy the ${inSentence(what)}`, text);
  return { _tag, toast: { ...toast, timeout: 0 } };
};

/** Leaves copying to the person: the browser refused to. */
const SelectWhole = Command.make("SelectWhole", { args: { id: Schema.String } }, ({ id }) =>
  Effect.sync(() => {
    const value = document.getElementById(id);
    if (value === null) return;
    value.style.setProperty("-webkit-user-select", "text");
    globalThis.getSelection()?.selectAllChildren(value);
  }),
);

const HoldCheck = Command.make("HoldCheck", { args: { text: Schema.String } }, ({ text }) =>
  Effect.as(Effect.sleep(Duration.millis(1200)), CopyMessage.ElapsedCopied({ text })),
);

const isCut = (box: HTMLElement) =>
  [...box.querySelectorAll("[data-slot=copy-text], [data-slot=copy-text] .truncate")].some(
    (line) => line.scrollWidth > line.clientWidth + 1,
  );

/** Someone who drags over a part of the text wants that part, so the press does not copy. */
const holdPicks = (box: HTMLElement) => {
  const listeners = new AbortController();
  box.addEventListener(
    "pointerdown",
    (from) => {
      const pick = (press: MouseEvent) => {
        const selection = globalThis.getSelection();
        const value = box.querySelector("[data-slot=copy-text]");
        if (
          press.target instanceof Node &&
          box.contains(press.target) &&
          press.detail > 0 &&
          Math.hypot(press.clientX - from.clientX, press.clientY - from.clientY) > 3 &&
          value !== null &&
          selection?.isCollapsed === false &&
          selection.containsNode(value, true)
        )
          press.stopPropagation();
      };
      globalThis.addEventListener("click", pick, { capture: true, once: true });
    },
    { signal: listeners.signal },
  );
  return listeners;
};

const MeasureCut = Mount.makeStream(
  "MeasureCut",
  { args: { text: Schema.String } },
  (box: HTMLElement, _args, changes) =>
    Stream.callback<ReturnType<typeof CopyMessage.MeasuredCut>>((queue) =>
      Effect.gen(function* () {
        const read = () => Queue.offerUnsafe(queue, CopyMessage.MeasuredCut({ cut: isCut(box) }));
        yield* Effect.acquireRelease(
          Effect.sync(() => holdPicks(box)),
          (listeners) => Effect.sync(() => listeners.abort()),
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

/** Splits off a trailing port, which stays whole: without it an address leads elsewhere. */
const partsOf = (text: string, keepsPort: boolean) => {
  const port = keepsPort ? (/:[0-9]+$/u.exec(text)?.[0] ?? "") : "";
  return { head: port === "" ? text : text.slice(0, -port.length), port };
};

/**
 * For what a person takes out of the panel: an address, a DNS record, a command, a secret, an ID for
 * the API. Everything else is a `PlainValue`.
 */
export const CopyValue = Html.component({
  name: "CopyValue",
  props: Schema.Struct({
    text: Schema.String,
    what: Schema.String,
    /** How the value reads where that differs from what it copies. */
    shown: Schema.optionalKey(Schema.String),
    /** Replaces "Copy the…" where several values of one kind sit together. */
    label: Schema.optionalKey(Schema.String),
    /** What the colour of its icon warns of. */
    note: Schema.optionalKey(Schema.NullOr(Schema.String)),
    icon: Schema.optionalKey(Schema.Struct({ name: IconName, look: Schema.String })),
    keepsPort: Schema.optionalKey(Schema.Boolean),
    look: Schema.optionalKey(Schema.String),
    /** A value too long for its place is cut. `wrap` never cuts, and `frame` wraps in a field's frame. */
    long: Schema.optionalKey(Schema.Literals(["cut", "wrap", "frame"])),
  }),
  model: Schema.Struct({
    copied: Schema.NullOr(Schema.String),
    cut: Schema.Boolean,
    tip: Schema.Boolean,
  }),
  message: CopyMessage,
}).make({
  init: () => ({ copied: null, cut: false, tip: false }),
  update: {
    ClickedCopy: ($, { textId }) =>
      $.evolve({ tip: false }).run(WriteClipboard.make({ text: $.props.text, textId })),
    SucceededCopy: ($, { text }) =>
      $.evolve({ copied: text })
        .send(ToastProvider, copiedNotice($.props.what, true))
        .run(HoldCheck.make({ text })),
    FailedCopy: ($, { textId }) =>
      $.send(ToastProvider, copiedNotice($.props.what, false)).run(
        SelectWhole.make({ id: textId }).pipe(Command.asNoop),
      ),
    ElapsedCopied: ($, { text }) =>
      $.model.copied === text ? $.evolve({ copied: null }) : $.model,
    MeasuredCut: ($, { cut }) => $.evolve({ cut }),
    RequestedTip: ($, { open }) => $.evolve({ tip: open }),
  },
  view: (h, model) => {
    const { text, what, shown = text, label, note = null, icon, long = "cut", look } = h.props;
    const copied = model.copied === text;
    const wraps = long === "wrap" || long === "frame";
    const isPartial = model.cut || shown !== text;
    const tips = !wraps && (isPartial || note !== null);
    const { head, port } = partsOf(shown, h.props.keepsPort === true);
    const words =
      port === ""
        ? [shown]
        : [
            h.span
              .class("flex min-w-0")
              .children(
                h.span.class("truncate").children(head),
                h.span.class("shrink-0").children(port),
              ),
          ];
    const value = h.span
      .class(
        "min-w-0 select-text pointer-coarse:select-none",
        wraps
          ? "max-h-40 overflow-y-auto wrap-anywhere whitespace-pre-wrap"
          : "truncate whitespace-pre",
      )
      .id(h.id("text"))
      .attr("data-slot", "copy-text")
      .children(words);
    return Tooltip(h, {
      props: { open: model.tip && tips, sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => CopyMessage.RequestedTip({ open: true }),
        RequestedClose: () => CopyMessage.RequestedTip({ open: false }),
      },
      view: (tooltip) =>
        h.span
          .class("inline-flex max-w-full min-w-0 items-start align-middle")
          .onMount(MeasureCut({ text: shown }))
          .children(
            tooltip
              .trigger(h.button.class(cn("group/copy copy-value", look)))
              .attrs({
                type: "button",
                "data-slot": "copy-value",
                "data-copied": copied ? "" : undefined,
                "data-framed": long === "frame" ? "" : undefined,
                "aria-label": label ?? `Copy ${inSentence(what)}`,
                "aria-describedby": label === undefined ? h.id("text") : undefined,
                "aria-description": note ?? undefined,
              })
              .on("click", CopyMessage.ClickedCopy({ textId: h.id("text") }))
              .children(
                icon === undefined
                  ? null
                  : h.span
                      .class("mt-px inline-flex shrink-0 [&_svg]:size-3.5", icon.look)
                      .children(Icon(h, icon.name)),
                value,
                Icon(
                  h,
                  copied ? "check" : "copy",
                  cn(
                    "mt-0.5 size-3",
                    copied
                      ? "text-success-foreground"
                      : "text-muted-foreground/75 group-hover/copy:text-foreground group-focus-visible/copy:text-foreground",
                  ),
                ).attr("data-slot", copied ? "copy-check" : "copy-icon"),
              ),
            tooltip
              .positioner(h.div.class(TOOLTIP.positioner))
              .children(
                tooltip
                  .popup(h.div.class(TOOLTIP.popup, "flex flex-col items-start gap-0.5"))
                  .children(
                    isPartial
                      ? h.span
                          .class("line-clamp-6 font-mono wrap-anywhere whitespace-pre-wrap")
                          .children(tips ? text : "")
                      : null,
                    note === null ? null : h.span.class("text-muted-foreground").children(note),
                  ),
              ),
          ),
    });
  },
});
