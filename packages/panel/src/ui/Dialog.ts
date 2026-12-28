import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, type Component, Mount, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Drawer } from "effect/ui/kit";

import { holdTop } from "../browser/holdTop.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { ButtonShape } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";
import { Viewport } from "./Viewport.ts";

/** The kit already puts a mount on the popup, and an element takes only one. */
const HoldTop = Mount.makeStream("HoldTop", {}, (header: HTMLElement) =>
  Stream.unwrap(
    Effect.as(
      Effect.acquireRelease(
        Effect.sync(() => holdTop(header.parentElement)),
        (detach) => Effect.sync(() => detach?.()),
      ),
      Stream.never,
    ),
  ),
);

const SurfaceMessage = UiSchema.TaggedEnum({
  Opened: {},
  Drawn: {},
  PressedBack: {},
  RequestedClose: {},
  Closed: {},
});

/** Turning a phone over a search leaves the button that opened it behind, with the other shell. */
const FocusSearch = Command.make("FocusSearch", {}, () =>
  Effect.callback<void>((resume) => {
    const look = () => {
      const focused = document.activeElement;
      if (focused === null || focused === document.body || !focused.checkVisibility()) {
        document.querySelector<HTMLElement>("[data-search-trigger]")?.focus();
      }
      resume(Effect.void);
    };
    // The kit hands focus back a frame after it settles, which fails when that button is hidden.
    requestAnimationFrame(() => requestAnimationFrame(look));
  }),
);

const SurfaceEvents = UiSchema.TaggedEnum({ RequestedClose: {}, Closed: {} });

const Surface = Html.component({
  name: "Surface",
  props: Schema.Struct({
    open: Schema.Boolean,
    dismissible: Schema.Boolean,
    /** Whether closing may hand focus to the button that searches, when what opened it is gone. */
    search: Schema.Boolean,
  }),
  model: Schema.Struct({ phone: Schema.NullOr(Schema.Boolean) }),
  message: SurfaceMessage,
  events: SurfaceEvents,
  reads: { viewport: Viewport },
}).make({
  init: () => ({ phone: null }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? SurfaceMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.evolve({ phone: $.reads.viewport.shell === "phone" }),
    Drawn: ($) => $.evolve({ phone: (phone) => phone ?? $.reads.viewport.shell === "phone" }),
    PressedBack: ($) => ($.props.dismissible ? $.emit(SurfaceEvents.RequestedClose()) : $.model),
    RequestedClose: ($) => ($.props.dismissible ? $.emit(SurfaceEvents.RequestedClose()) : $.model),
    Closed: ($) => {
      if ($.props.open) return $.model;
      const closed = $.emit(SurfaceEvents.Closed());
      return $.props.search ? closed.run(FocusSearch.make().pipe(Command.asNoop)) : closed;
    },
  },
  subscriptions: ({ props }) =>
    props.open
      ? [
          Subscription.make("drawn", Stream.succeed(SurfaceMessage.Drawn())),
          Subscription.make(
            "back",
            Navigation.pipe(
              Effect.map(({ backs }) => Stream.map(backs, () => SurfaceMessage.PressedBack())),
              Stream.unwrap,
            ),
          ),
        ]
      : [],
  parts: (p, model) =>
    p.child(Drawer, {
      props: { open: p.props.open, disablePointerDismissal: !p.props.dismissible },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => SurfaceMessage.RequestedClose(),
        Settled: ({ open }) => (open ? undefined : SurfaceMessage.Closed()),
        Snapped: () => undefined,
      },
      parts: (drawer) => ({
        ...drawer,
        phone: model.phone ?? p.reads.viewport.shell === "phone",
      }),
    }),
});

type PartsOf<C> =
  C extends Component.Headless<
    infer _P,
    infer _E,
    infer Parts,
    infer _R,
    infer _Rcv,
    infer _Sh,
    infer _SV,
    infer _Rp,
    infer _K,
    infer _Model,
    infer _Msg,
    infer _L
  >
    ? Parts
    : never;

export type DialogParts = PartsOf<typeof Surface>;

const CloseButton = <M>(h: Html.H<M>, dialog: DialogParts, className: string, label = "Close") =>
  dialog
    .close(
      ButtonShape(h, {
        variant: "ghost",
        size: dialog.phone ? "toolbar-icon" : "icon-sm",
        className,
      }),
    )
    .attrs({ "data-slot": "dialog-close", "aria-label": label })
    .children(Icon(h, "close"));

export const DialogCancel = <M>(
  h: Html.H<M>,
  dialog: DialogParts,
  options: { readonly label?: string; readonly disabled?: boolean } = {},
) =>
  dialog.phone
    ? null
    : dialog
        .close(ButtonShape(h, { variant: "ghost", className: "touch-target" }))
        .disabled(options.disabled ?? false)
        .children(options.label ?? "Cancel");

export const Dialog = <
  M,
  const B extends View.Children<M>,
  const F extends View.Children<M> = [],
  const S extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly open: boolean;
    readonly title: string;
    readonly description?: string;
    readonly dismissible?: boolean;
    readonly alert?: boolean;
    /** Leaves scrolling and padding to the body, and keeps one height while results narrow. */
    readonly search?: boolean;
    /** A `search` whose title only a screen reader needs on a desktop. */
    readonly palette?: boolean;
    /**
     * `right` slides in beside the page on a desktop. `log` does so on a phone too, and leaves
     * scrolling and padding to the body, which reads a log at full height.
     */
    readonly side?: "right" | "log";
    /** Room for text side by side, such as code. */
    readonly wide?: boolean;
    /** Beside the title, such as a badge. */
    readonly status?: S;
    /** Names the only way out of a sheet, whose footer leaves its cancel button out. */
    readonly closeLabel?: "Cancel";
    readonly onClose: M;
    readonly onClosed?: M;
    readonly body: (dialog: DialogParts) => B;
    readonly footer?: (dialog: DialogParts) => F;
  },
) => {
  const dismissible = options.dismissible ?? true;
  const palette = options.palette === true;
  const search = palette || options.search === true;
  const { footer } = options;
  const role = options.alert === true ? "alertdialog" : "dialog";
  const sheet = (dialog: DialogParts) => [
    dialog.backdrop(
      h.div
        .class("sheet-backdrop fixed inset-0 z-50 bg-black/45 backdrop-blur-xs")
        .attr("data-slot", "dialog-overlay"),
    ),
    dialog
      .viewport(h.div.class("fixed inset-x-0 phone-sheet-viewport z-50 flex items-end"))
      .children(
        dialog
          .popup(
            h.div.class(
              "swipe-sheet flex max-h-full w-full phone-sheet flex-col overflow-hidden rounded-t-3xl border-t bg-popover text-sm text-popover-foreground shadow-lg outline-none",
              search && "phone-sheet-search",
            ),
          )
          .attrs({
            "data-slot": "sheet-content",
            "data-side": "bottom",
            "data-swipe-ignore": dismissible ? undefined : "",
            role,
          })
          .children(
            h.header
              .class("shrink-0 touch-none px-4 pt-2 select-none tight:not-focus-within:hidden")
              .children(
                h.div
                  .class(
                    "mx-auto h-1 w-9 rounded-full bg-foreground/25",
                    !dismissible && "invisible",
                  )
                  .attr("aria-hidden", "true"),
                h.div
                  .class("flex min-h-11 items-center gap-2")
                  .children(
                    dialog
                      .title(
                        h.h2.class(
                          "my-1.5 line-clamp-2 min-w-0 flex-1 text-base font-semibold wrap-anywhere",
                        ),
                      )
                      .attr("data-slot", "dialog-title")
                      .children(options.title),
                    dismissible ? CloseButton(h, dialog, "-mr-2", options.closeLabel) : null,
                  ),
              ),
            dialog
              .content(h.div.class("flex min-h-0 flex-auto", search ? "search-body" : "flex-col"))
              .children(
                search && options.description !== undefined
                  ? dialog.description(h.p.class("sr-only")).children(options.description)
                  : null,
                search
                  ? options.body(dialog)
                  : h.div
                      .class(
                        "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-1 [&_[data-slot=input]]:min-h-10",
                        footer === undefined ? "phone-sheet-bottom" : "pb-4",
                      )
                      .attr("data-slot", "scroll-area-viewport")
                      .children(
                        options.description === undefined
                          ? null
                          : dialog
                              .description(
                                h.p.class(
                                  "mb-4 text-sm leading-5 wrap-anywhere text-muted-foreground last:mb-0",
                                ),
                              )
                              .children(options.description),
                        options.body(dialog),
                      ),
                footer === undefined
                  ? null
                  : h.div
                      .class(
                        "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 pt-3 phone-sheet-bottom tight:not-focus-within:hidden [&_button]:min-h-11 [&_button]:grow",
                      )
                      .attr("data-slot", "dialog-footer")
                      .children(footer(dialog)),
              ),
          ),
      ),
  ];
  const modal = (dialog: DialogParts) => [
    dialog.backdrop(
      h.div
        .class(
          "fixed inset-0 isolate z-50 bg-black/10 duration-(--duration-pop) supports-backdrop-filter:backdrop-blur-xs motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:fill-mode-forwards",
        )
        .attr("data-slot", "dialog-overlay"),
    ),
    dialog.viewport(h.div.class("pointer-events-none fixed inset-0 z-50")).children(
      dialog
        .popup(
          h.div.class(
            "pointer-events-auto fixed visible-dialog left-1/2 z-50 flex w-full max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col overscroll-contain rounded-xl bg-popover text-sm text-popover-foreground ring-1 ring-foreground/10 transition-none duration-(--duration-pop) outline-none motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
            palette
              ? "visible-palette overflow-hidden"
              : "-translate-y-1/2 gap-4 overflow-y-auto p-4",
            palette || options.alert === true
              ? "sm:max-w-sm"
              : options.wide === true
                ? "sm:max-w-3xl"
                : "sm:max-w-lg",
          ),
        )
        .attrs({ "data-slot": "dialog-content", "data-swipe-ignore": "", role })
        .children(
          h.div
            .class(
              cn(
                palette ? "sr-only" : "flex flex-col gap-2",
                dismissible && options.alert !== true && !palette && "pr-8",
              ),
            )
            .attr("data-slot", "dialog-header")
            .onMount(HoldTop())
            .children(
              dialog
                .title(h.h2.class("text-base leading-snug font-medium wrap-anywhere"))
                .attr("data-slot", "dialog-title")
                .children(options.title),
              options.description === undefined
                ? null
                : dialog
                    .description(h.p.class("text-sm wrap-anywhere text-muted-foreground"))
                    .children(options.description),
            ),
          search
            ? options.body(dialog)
            : h.div
                .class("-mx-4 -my-2 min-h-0 flex-1 overflow-y-auto px-4 py-2")
                .children(options.body(dialog)),
          footer === undefined
            ? null
            : h.div
                .class(
                  "-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:items-center sm:justify-end",
                )
                .attr("data-slot", "dialog-footer")
                .children(footer(dialog)),
          dismissible && options.alert !== true && !palette
            ? CloseButton(h, dialog, "touch-target absolute top-2 right-2")
            : null,
        ),
    ),
  ];
  const log = options.side === "log";
  /** A log opens with its sheet focused, so keys scroll it rather than press its first button. */
  const drawer = (dialog: DialogParts) => {
    const frame = dialog.popup(
      h.div.class(
        "pointer-events-auto absolute right-0 flex visible-frame w-full flex-col bg-popover bg-clip-padding text-sm text-popover-foreground shadow-lg outline-none transition-[opacity,translate] duration-250 ease-panel data-ending-style:translate-x-10 data-ending-style:opacity-0 motion-reduce:transition-none sm:border-l starting:translate-x-10 starting:opacity-0 phone:pt-safe",
        log ? "sm:max-w-3xl" : "sm:max-w-2xl",
      ),
    );
    return [
      dialog.backdrop(
        h.div
          .class(
            "fixed inset-0 z-50 bg-black/10 transition-opacity duration-200 data-ending-style:opacity-0 supports-backdrop-filter:backdrop-blur-xs motion-reduce:transition-none starting:opacity-0",
          )
          .attr("data-slot", "sheet-overlay"),
      ),
      dialog.viewport(h.div.class("pointer-events-none fixed inset-0 z-50")).children(
        (log ? dialog.initialFocus(frame) : frame)
          .attrs({
            "data-slot": "sheet-content",
            "data-side": "right",
            "data-swipe-ignore": "",
            role,
          })
          .children(
            h.div
              .class(
                "flex shrink-0 flex-col gap-0.5 pr-12",
                log ? "px-4 pt-3 pb-1" : "border-b p-4",
              )
              .attr("data-slot", "sheet-header")
              .children(
                dialog
                  .title(
                    h.h2.class(
                      "flex min-w-0 items-center gap-2 text-base leading-snug font-medium text-foreground",
                    ),
                  )
                  .attr("data-slot", "dialog-title")
                  .children(
                    h.span
                      .class(log ? "min-w-0 truncate" : "wrap-anywhere")
                      .children(options.title),
                    options.status,
                  ),
                options.description === undefined
                  ? null
                  : dialog
                      .description(h.p.class("text-sm wrap-anywhere text-muted-foreground"))
                      .children(options.description),
              ),
            log
              ? options.body(dialog)
              : h.div
                  .class("min-h-0 flex-1 overflow-y-auto overscroll-contain p-4")
                  .children(options.body(dialog)),
            footer === undefined
              ? null
              : h.div
                  .class(
                    "mt-auto flex shrink-0 flex-row flex-wrap items-center justify-end gap-2 border-t p-4 phone:[&_button]:grow",
                    log && "phone:mobile-dock desk:py-3",
                  )
                  .attr("data-slot", "dialog-footer")
                  .children(footer(dialog)),
            dismissible
              ? CloseButton(
                  h,
                  dialog,
                  "touch-target absolute top-3 right-3 phone:top-[calc(0.75rem+env(safe-area-inset-top))]",
                )
              : null,
          ),
      ),
    ];
  };
  const shown = (dialog: DialogParts) => {
    if (log || (options.side === "right" && !dialog.phone)) return drawer(dialog);
    if (options.alert === true) return modal({ ...dialog, phone: false });
    return dialog.phone ? sheet(dialog) : modal(dialog);
  };
  return Surface(h, {
    key: options.key,
    props: { open: options.open, dismissible, search },
    onEmit: { RequestedClose: () => options.onClose, Closed: () => options.onClosed },
    view: (dialog) =>
      h.div.class("contents").children(dialog.portal(h.div)?.children(shown(dialog))),
  });
};
