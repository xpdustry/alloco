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
import { FileName } from "./FileName.ts";
import { Icon, IconName } from "./Icons.ts";
import { notice } from "./notices.ts";
import { TOOLTIP } from "./popupLook.ts";

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: { textId: Schema.String },
  SucceededCopy: { text: Schema.String },
  FailedCopy: { textId: Schema.String },
  ElapsedCopied: { text: Schema.String },
  MeasuredCut: { cut: Schema.Boolean },
  ToggledFold: {},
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

const px = (length: string) => Number.parseFloat(length) || 0;

/** Against the whole box, so the chevron cannot keep a value cut that fits without it. */
const isCut = (box: HTMLElement) => {
  const line = box.querySelector("[data-slot=copy-preview], [data-slot=copy-text]");
  const button = line?.closest("button") ?? null;
  const glyph = button?.querySelector(":scope > svg:last-child") ?? null;
  if (line === null || button === null || glyph === null) return false;
  if (/[\r\n]/u.test(line.textContent ?? "")) return true;
  const rest = px(getComputedStyle(glyph).width) + px(getComputedStyle(button).columnGap);
  return line.scrollWidth + rest > box.clientWidth + 1;
};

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

const PathWords = <M>(h: Html.H<M>, path: string, layout: "line" | "stacked") => {
  const name = path.slice(path.lastIndexOf("/") + 1) || path;
  return [
    h.span
      .class("flex min-w-0", layout === "stacked" && "flex-col")
      .children(
        h.span
          .class("min-w-0 truncate text-muted-foreground", layout === "stacked" && "text-2xs")
          .children(path.slice(0, -name.length)),
        h.span
          .class("max-w-full min-w-0 shrink-0")
          .attr("data-slot", "file-name")
          .children(FileName(h, name)),
      ),
  ];
};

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
    /** Mutes the folders of a path, which alone give way to its name. `stacked` puts them above it. */
    path: Schema.optionalKey(Schema.Literals(["line", "stacked"])),
    look: Schema.optionalKey(Schema.String),
    /**
     * A value too long for its place is cut. `unfold` adds a chevron that shows the rest in place,
     * `wrap` never cuts, and `frame` wraps inside a field's frame. `cut-start` keeps the end in view.
     */
    long: Schema.optionalKey(Schema.Literals(["cut", "cut-start", "unfold", "wrap", "frame"])),
  }),
  model: Schema.Struct({
    copied: Schema.NullOr(Schema.String),
    cut: Schema.Boolean,
    open: Schema.Boolean,
    tip: Schema.Boolean,
  }),
  message: CopyMessage,
}).make({
  init: () => ({ copied: null, cut: false, open: false, tip: false }),
  update: {
    ClickedCopy: ($, { textId }) =>
      $.evolve({ tip: false }).run(WriteClipboard.make({ text: $.props.text, textId })),
    SucceededCopy: ($, { text }) =>
      $.evolve({ copied: text })
        .send(ToastProvider, copiedNotice($.props.what, true))
        .run(HoldCheck.make({ text })),
    FailedCopy: ($, { textId }) =>
      $.evolve({ open: true })
        .send(ToastProvider, copiedNotice($.props.what, false))
        .run(SelectWhole.make({ id: textId }).pipe(Command.asNoop)),
    ElapsedCopied: ($, { text }) =>
      $.model.copied === text ? $.evolve({ copied: null }) : $.model,
    MeasuredCut: ($, { cut }) => $.evolve({ cut }),
    ToggledFold: ($) => $.evolve({ open: !$.model.open, tip: false }),
    RequestedTip: ($, { open }) => $.evolve({ tip: open }),
  },
  view: (h, model) => {
    const { text, what, shown = text, label, note = null, icon, long = "cut", look } = h.props;
    const copied = model.copied === text;
    const wraps = long === "wrap" || long === "frame";
    const folds = long === "unfold" && model.cut;
    const isPartial = (model.cut && !model.open) || shown !== text;
    const tips = !wraps && (isPartial || note !== null);
    const { head, port } = partsOf(shown, h.props.keepsPort === true);
    const words =
      h.props.path !== undefined
        ? PathWords(h, shown, h.props.path)
        : port === ""
          ? [shown]
          : [
              h.span
                .class("flex min-w-0")
                .children(
                  h.span.class("truncate").children(head),
                  h.span.class("shrink-0").children(port),
                ),
            ];
    const value = folds
      ? h.span
          .class("value-disclosure")
          .attr("data-open", model.open ? "true" : undefined)
          .children(
            h.span
              .class("absolute inset-x-0 top-0 truncate whitespace-pre select-none")
              .attrs({ "aria-hidden": "true", "data-slot": "copy-preview" })
              .children(shown),
            h.span
              .class("overflow-hidden wrap-anywhere whitespace-pre-wrap select-text")
              .id(h.id("text"))
              .attr("data-slot", "copy-text")
              .children(shown),
          )
      : h.span
          .class(
            "min-w-0 select-text pointer-coarse:select-none",
            wraps
              ? "max-h-40 overflow-y-auto wrap-anywhere whitespace-pre-wrap"
              : long === "cut-start"
                ? "block truncate-start"
                : "truncate whitespace-pre",
          )
          .id(h.id("text"))
          .attr("data-slot", "copy-text")
          .children(long === "cut-start" ? [h.bdi(shown)] : words);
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
            folds
              ? h.button
                  .class("copy-unfold")
                  .attrs({
                    type: "button",
                    "aria-label": `${model.open ? "Collapse" : "Expand"} ${inSentence(what)}`,
                    "aria-expanded": `${model.open}`,
                    "aria-controls": h.id("text"),
                  })
                  .on("click", CopyMessage.ToggledFold())
                  .children(
                    Icon(
                      h,
                      "chevronDown",
                      cn(
                        "size-3.5 duration-200 ease-panel motion-safe:transition-transform",
                        model.open && "rotate-180",
                      ),
                    ),
                  )
              : null,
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
