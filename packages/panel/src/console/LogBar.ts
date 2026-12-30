import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { listen } from "../browser/listen.ts";
import { watchDisplayed } from "../browser/watchDisplayed.ts";
import { buttonLook, PlainButton } from "../ui/Button.ts";
import { PaneBar } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { LogAction } from "./logState.ts";

const LogTask = Schema.Literals(["pin", "copy", "clear"]);
type LogTask = typeof LogTask.Type;

const Message = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  PickedOption: { value: Schema.String },
  Measured: { toggles: Schema.Boolean },
  Focused: {},
});

const Events = UiSchema.TaggedEnum({
  Acted: { action: LogAction },
  Asked: { task: LogTask },
});

const FindInput = Html.ref("LogFindInput", "input");
const FindButton = Html.ref("LogFindButton", "button");

const isTask = Schema.is(LogTask);

const typedInto = (target: Element) =>
  target.closest("input, textarea, select, [contenteditable=true]") !== null;

const findAction = (bar: HTMLElement, event: KeyboardEvent): LogAction | null => {
  const { target, key } = event;
  if (event.defaultPrevented || event.isComposing || !(target instanceof Element)) return null;
  if (target.closest("[role=menu], [role=combobox]") !== null) return null;
  if (bar.closest("[inert]") !== null) return null;
  if (target.closest("[role=dialog]") !== bar.closest("[role=dialog]")) return null;
  const input = bar.querySelector<HTMLInputElement>("[data-log-find]");
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
  const command = (event.ctrlKey || event.metaKey) && !event.altKey;
  if ((plain && key === "/" && !typedInto(target)) || (command && key.toLowerCase() === "f"))
    return LogAction.OpenedFind();
  if (input === null) return null;
  if (key === "Escape") return LogAction.ClosedFind();
  if (key === "F3" || (key === "Enter" && target === input))
    return LogAction.Stepped({ step: event.shiftKey ? -1 : 1 });
  return null;
};

/** Before Escape reaches the sheet around the log. */
const FindKeys = Mount.makeStream("FindKeys", {}, (bar: HTMLElement) =>
  listen<typeof Message.Type>((emit) => {
    const listening = new AbortController();
    const onKey = (event: KeyboardEvent) => {
      const action = findAction(bar, event);
      if (action === null) return;
      event.preventDefault();
      event.stopPropagation();
      emit(Message.Acted({ action }));
    };
    globalThis.addEventListener("keydown", onKey, { capture: true, signal: listening.signal });
    return () => listening.abort();
  }),
);

const WatchToggles = Mount.makeStream("WatchToggles", {}, (node: HTMLElement) =>
  listen(watchDisplayed(node)).pipe(
    Stream.changes,
    Stream.map((toggles) => Message.Measured({ toggles })),
  ),
);

const PRESSED = "bg-secondary text-secondary-foreground hover:bg-secondary/80";

const Toggle = (
  h: Html.H<typeof Message.Type>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly tip?: string;
    readonly icon: IconName;
    readonly pressed?: boolean;
    readonly disabled?: boolean;
    readonly action: LogAction;
  },
) =>
  ToolbarToggle(h, {
    key: options.key,
    props: {
      label: options.label,
      icon: options.icon,
      disabled: options.disabled === true,
      className: options.pressed === true ? PRESSED : "",
      ...(options.tip === undefined ? {} : { tip: options.tip }),
      ...(options.pressed === undefined ? {} : { pressed: options.pressed }),
    },
    onEmit: { Pressed: () => Message.Acted({ action: options.action }) },
  });

const FIND =
  "text-muted-foreground @md/log:mx-0 @md/log:w-44 @md/log:justify-start @md/log:border-border @md/log:bg-background/50 @md/log:px-2 @md/log:text-xs";

const FindBox = (
  h: Html.H<typeof Message.Type>,
  query: string,
  caption: string | null,
  canStep: boolean,
) =>
  h.div
    .key("search")
    .class(
      "flex min-w-0 flex-1 items-center gap-0.5 @2xl/log:max-w-96 pointer-coarse:gap-0 phone:gap-0",
    )
    .attrs({ role: "search", "aria-label": "Log search" })
    .children(
      h.div
        .class(
          "flex h-8 min-w-0 flex-1 items-center rounded-lg border border-input transition-colors has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/35 dark:bg-input/30",
        )
        .children(
          h.span
            .class("flex shrink-0 pl-2 text-muted-foreground max-sm:hidden")
            .children(Icon(h, "search")),
          Input(h, {
            element: h.input
              .ref(FindInput)
              .class(
                "h-full min-w-0 flex-1 bg-transparent px-2 text-base outline-none placeholder:text-muted-foreground desk:text-sm",
              )
              .attrs({
                "data-log-find": "",
                "aria-label": "Find in logs",
                placeholder: "Find in logs",
                autocomplete: "off",
                autocapitalize: "none",
                spellcheck: "false",
                enterkeyhint: "search",
              }),
            props: { value: query },
            onUpdate: ({ value }) =>
              Message.Acted({ action: LogAction.UpdatedQuery({ query: value }) }),
          }),
          caption === null
            ? null
            : h.span
                .class(
                  "shrink-0 pr-2 text-2xs whitespace-nowrap text-muted-foreground tabular-nums",
                )
                .attr("role", "status")
                .children(caption),
        ),
      Toggle(h, {
        key: "previous",
        label: "Previous match",
        tip: "Previous match (Shift+Enter)",
        icon: "arrowUp",
        disabled: !canStep,
        action: LogAction.Stepped({ step: -1 }),
      }),
      Toggle(h, {
        key: "next",
        label: "Next match",
        tip: "Next match (Enter)",
        icon: "arrowDown",
        disabled: !canStep,
        action: LogAction.Stepped({ step: 1 }),
      }),
      Toggle(h, {
        key: "close",
        label: "Close search",
        tip: "Close search (Esc)",
        icon: "close",
        action: LogAction.ClosedFind(),
      }),
    );

const LogBarProps = Schema.Struct({
  look: Schema.Struct({ wrap: Schema.Boolean, stamps: Schema.Boolean }),
  /** Whether the lines have a time. */
  timed: Schema.Boolean,
  query: Schema.NullOr(Schema.String),
  caption: Schema.NullOr(Schema.String),
  canStep: Schema.Boolean,
  empty: Schema.Boolean,
  /** Null for a log that is complete. */
  follow: Schema.NullOr(Schema.Boolean),
  /** Null when the overview does not show this log. */
  pinned: Schema.NullOr(Schema.Boolean),
});
type LogBarProps = typeof LogBarProps.Type;

const entriesOf = (
  { look, timed, empty, pinned }: LogBarProps,
  toggles: boolean,
): ReadonlyArray<MenuEntry> => [
  ...(toggles
    ? []
    : [
        { value: "wrap", label: "Wrap long lines", icon: "wrap", ticked: look.wrap } as const,
        ...(timed
          ? [
              {
                value: "stamps",
                label: "Show timestamps",
                icon: "clock",
                ticked: look.stamps,
              } as const,
            ]
          : []),
      ]),
  ...(pinned === null
    ? []
    : [
        {
          value: "pin",
          label: pinned ? "Unpin from overview" : "Pin to overview",
          icon: pinned ? "pinOff" : "pin",
        } as const,
      ]),
  {
    value: "copy",
    label: "Copy logs",
    icon: "copy",
    disabled: empty,
    separated: !toggles || pinned !== null,
  },
  ...(pinned === null
    ? []
    : [{ value: "clear", label: "Clear view", icon: "eraser", disabled: empty } as const]),
];

const OpenFind = (h: Html.H<typeof Message.Type>) =>
  PlainButton(h)
    .ref(FindButton)
    .key("find")
    .class(buttonLook({ variant: "ghost", size: "toolbar-icon", className: FIND }))
    .attrs({
      "data-slot": "button",
      "data-compact-control": "toolbar-icon",
      "aria-label": "Find in logs",
      "aria-keyshortcuts": "/ Control+f Meta+f",
    })
    .on("click", Message.Acted({ action: LogAction.OpenedFind() }))
    .children(
      h.span
        .class("inline-flex items-center gap-2 @md/log:w-full")
        .children(
          Icon(h, "search", "size-3.5"),
          h.span.class("mr-auto hidden @md/log:inline").children("Find in logs"),
          h.kbd
            .class(
              "pointer-events-none hidden h-5 min-w-5 items-center justify-center rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none @md/log:inline-flex",
            )
            .children("/"),
        ),
    );

/** The tools above a log. The owner of the log applies the actions they ask for. */
export const LogBar = Html.component({
  name: "LogBar",
  props: LogBarProps,
  model: Schema.Struct({ toggles: Schema.Boolean }),
  message: Message,
  events: Events,
  slots: ["start"],
}).make({
  init: () => ({ toggles: true }),
  update: {
    Acted: ($, { action }) => {
      const next = $.emit(Events.Acted({ action }));
      if (action._tag === "OpenedFind")
        return next.run(HtmlCommand.focus(FindInput, () => Message.Focused()));
      return action._tag === "ClosedFind"
        ? next.run(HtmlCommand.focus(FindButton, () => Message.Focused()))
        : next;
    },
    PickedOption: ($, { value }) => {
      if (value === "wrap") return $.emit(Events.Acted({ action: LogAction.ToggledWrap() }));
      if (value === "stamps") return $.emit(Events.Acted({ action: LogAction.ToggledStamps() }));
      return isTask(value) ? $.emit(Events.Asked({ task: value })) : $.model;
    },
    Measured: ($, { toggles }) => $.set({ toggles }),
    Focused: ($) => $.model,
  },
  view: (h, { toggles }) => {
    const { look, timed, query, caption, canStep, empty, follow, pinned } = h.props;
    const open = query !== null;
    const hide = open && "@max-2xl/log:hidden";
    const entries = entriesOf(h.props, toggles);
    return PaneBar(h, "@container/log tight:not-focus-within:hidden")
      .onMount(FindKeys())
      .children(
        h.div.class("flex min-w-0 flex-1 items-center gap-1").children(
          h.div.class(cn("mr-auto flex min-w-0 items-center gap-1", hide)).children(h.slots.start),
          open ? FindBox(h, query, caption, canStep) : OpenFind(h),
          h.div.class(cn("flex toolbar-icons", hide)).children(
            follow === null || open
              ? null
              : Toggle(h, {
                  key: "follow",
                  label: follow ? "Pause scrolling" : "Follow output",
                  icon: follow ? "pause" : "toEnd",
                  pressed: !follow,
                  action: LogAction.ToggledFollow(),
                }),
            h.div
              .class("hidden toolbar-icons @2xl/log:flex")
              .onMount(WatchToggles())
              .children(
                h.span.class("mx-1 h-4 w-px bg-border"),
                Toggle(h, {
                  key: "wrap",
                  label: "Wrap long lines",
                  icon: "wrap",
                  pressed: look.wrap,
                  action: LogAction.ToggledWrap(),
                }),
                timed
                  ? Toggle(h, {
                      key: "stamps",
                      label: "Show timestamps",
                      icon: "clock",
                      pressed: look.stamps,
                      action: LogAction.ToggledStamps(),
                    })
                  : null,
              ),
            toggles && pinned === null
              ? Hint(h, {
                  key: "copy",
                  props: {
                    text: "Copy logs",
                    label: "Copy logs",
                    look: buttonLook({ variant: "ghost", size: "toolbar-icon" }),
                    attrs: {
                      "data-slot": "button",
                      "data-compact-control": "toolbar-icon",
                      ...(empty ? { "aria-disabled": "true" } : {}),
                    },
                  },
                  onEmit: { Pressed: () => Message.PickedOption({ value: "copy" }) },
                  slots: { content: [Icon(h, "copy")] },
                })
              : Menu(h, {
                  key: "options",
                  props: {
                    label: "Log options",
                    entries,
                    look: buttonLook({ variant: "ghost", size: "toolbar-icon" }),
                    popup: "w-48",
                    attrs: { "data-compact-control": "toolbar-icon" },
                  },
                  onEmit: { Picked: ({ value }) => Message.PickedOption({ value }) },
                  slots: { trigger: [Icon(h, "more")], footer: null },
                }),
          ),
        ),
      );
  },
});
