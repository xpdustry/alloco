import { Access, Permissions } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, Mount, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { PlainButton } from "../../ui/Button.ts";
import { cn } from "../../ui/cn.ts";
import { FilterField } from "../../ui/FilterField.ts";
import { Fold } from "../../ui/Fold.ts";
import { Icon, type IconName } from "../../ui/Icons.ts";
import { ToolbarToggle } from "../../ui/ToolbarToggle.ts";
import {
  beyondOf,
  blockedWith,
  brought,
  countIn,
  droppedFrom,
  GROUP_IDS,
  type GroupId,
  inView,
  isFloor,
  type Line,
  linesOf,
  type Permission,
  type PermissionLine,
  pickedOn,
  quoted,
  settled,
  stateOf,
  tallyOf,
  type TickState,
} from "./permissionCatalogTree.ts";

const PermissionIds = Schema.Array(Access.Permission);

export const FLOOR_NOTE = "Any access includes viewing status, usage and addresses.";

const GROUP_ICONS: Readonly<Record<GroupId, IconName>> = {
  console: "terminal",
  power: "power",
  files: "file",
  settings: "sliders",
  servers: "server",
  network: "globe",
  access: "users",
  node: "cpu",
};

const GroupName = Schema.Literals(Permissions.GROUPS.map(({ id }) => id));

const RowKey = Schema.Literals([
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Enter",
  " ",
]);
const isRowKey = Schema.is(RowKey);

const OutlineMessage = UiSchema.TaggedEnum({
  ToggledGroup: { group: GroupName },
  ClickedFoldAll: { open: Schema.Array(GroupName) },
  UpdatedQuery: { query: Schema.String },
  ToggledPermission: { id: Access.Permission },
  TickedGroup: { group: GroupName },
  FocusedRow: { row: Schema.String },
  PressedKey: { row: Schema.String, key: RowKey },
});
type OutlineMessage = typeof OutlineMessage.Type;

const OutlineEvents = UiSchema.TaggedEnum({
  Changed: { held: PermissionIds, along: PermissionIds },
});

const OutlineProps = Schema.Struct({
  label: Schema.String,
  held: PermissionIds,
  along: Schema.optionalKey(PermissionIds),
  elsewhere: Schema.optionalKey(Schema.Boolean),
  floor: Schema.optionalKey(Schema.Literals(["rows", "hidden", "noted"])),
  listed: Schema.optionalKey(PermissionIds),
  blocked: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Access.Permission, reason: Schema.String })),
  ),
  through: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Access.Permission, by: Schema.String })),
  ),
  scope: Schema.optionalKey(Schema.String),
  find: Schema.optionalKey(Schema.String),
  heldOnly: Schema.optionalKey(Schema.Boolean),
  editable: Schema.Boolean,
  disabled: Schema.optionalKey(Schema.Boolean),
  flush: Schema.optionalKey(Schema.Boolean),
});
type OutlineProps = typeof OutlineProps.Type;

const outlineOf = (props: OutlineProps) => {
  const { elsewhere = false, floor = "rows", scope = "" } = props;
  const given = new Set(props.held);
  const held = settled(given, elsewhere);
  const worth = props.listed === undefined ? null : new Set(props.listed);
  const reasons = new Map(props.blocked?.map(({ id, reason }) => [id, reason]));
  const blocked = blockedWith(held, (id) => reasons.get(id) ?? null);
  const listed = (id: Permission) =>
    (floor === "rows" || !isFloor(id)) && (given.has(id) || worth === null || worth.has(id));
  const comes = (id: Permission) => brought(held, id, elsewhere);
  return {
    elsewhere,
    scope,
    held,
    blocked,
    listed,
    comes,
    along: new Set(props.along ?? []),
    drawn: (id: Permission) => listed(id) && (props.heldOnly !== true || held.has(id) || comes(id)),
    may: (id: Permission) => !comes(id) && (held.has(id) || blocked(id) === null),
    countOf: (group: GroupId, query: string) =>
      countIn(group, held, listed, query, elsewhere, scope),
  };
};
type Outline = ReturnType<typeof outlineOf>;

const opensOn = (props: OutlineProps) => {
  const outline = outlineOf(props);
  return GROUP_IDS.filter((group) => {
    const count = outline.countOf(group, "");
    return props.editable ? stateOf(count) === "some" : count.held > 0;
  });
};

type H = Html.H<OutlineMessage>;

const RowRef = Html.ref("PermissionRow", "div");

const keyOf = (line: Line) => (line.kind === "group" ? `group:${line.id}` : line.id);

const RAIL = "absolute border-foreground/20";

const Lead = <const C extends View.Children<OutlineMessage>>(
  h: H,
  still: boolean,
  ...children: C
) =>
  h.span
    .class("flex h-8 w-6 shrink-0 items-center justify-center", !still && "pointer-coarse:h-11")
    .children(...children);

/** Ticks a group without the press also folding the row around the box. */
const KeepPress = Mount.make("KeepPress", {}, (button: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listening = new AbortController();
      button.addEventListener("click", (event) => event.stopPropagation(), listening);
      return listening;
    }),
    (listening) => Effect.sync(() => listening.abort()),
  ).pipe(Effect.as(Component.noop)),
);

/** The panel's checkbox, drawn only: the row around it is what gets ticked. */
const Tick = (h: H, state: TickState, locked = false) =>
  h.span
    .class(
      cn(
        "flex size-4 shrink-0 items-center justify-center rounded-sm border border-input transition-colors dark:bg-input/30",
        state !== "off" && "border-primary bg-primary text-primary-foreground dark:bg-primary",
        locked && "opacity-50",
      ),
    )
    .attr("aria-hidden", "true")
    .children(state === "off" ? null : Icon(h, state === "on" ? "check" : "minus", "size-3.5"));

const Rails = (h: H, line: PermissionLine, still: boolean) => [
  ...line.trail.map((on, index) =>
    h.span
      .key(`trail-${index}`)
      .class("relative w-6 shrink-0 self-stretch")
      .attr("aria-hidden", "true")
      .children(on ? h.span.class(RAIL, "inset-y-0 left-1/2 border-l") : null),
  ),
  h.span
    .key("elbow")
    .class("relative w-6 shrink-0 self-stretch")
    .attr("aria-hidden", "true")
    .children(
      line.last
        ? h.span.class(
            RAIL,
            cn(
              "top-0 left-1/2 h-4 w-1/2 rounded-bl-md border-b border-l",
              !still && "pointer-coarse:h-5.5",
            ),
          )
        : [
            h.span.class(RAIL, "inset-y-0 left-1/2 border-l"),
            h.span.class(
              RAIL,
              cn("top-4 left-1/2 w-1/2 border-t", !still && "pointer-coarse:top-5.5"),
            ),
          ],
    ),
];

const LockNote = (h: H, text: string) =>
  h.span
    .class("flex items-center gap-1 text-xs text-muted-foreground")
    .children(Icon(h, "lock", "size-3 shrink-0"), text);

const Beyond = (h: H, id: Permission, listed: Outline["listed"]) => {
  const entries = beyondOf(id, listed);
  if (entries.length === 0) return null;
  const warns = [...new Set(entries.flatMap((each) => (each.warns === null ? [] : [each.warns])))];
  return h.span
    .class("basis-full text-xs text-muted-foreground")
    .children(
      `Also gives ${quoted(entries.map(({ label }) => label))}.`,
      warns.length === 0
        ? null
        : h.span.class("text-warning-foreground").children(` ${warns.join(" ")}`),
    );
};

const Row = (h: H, line: Line, options: { readonly focusable: boolean; readonly still: boolean }) =>
  h.div
    .key(keyOf(line))
    .ref(RowRef.at(keyOf(line)))
    .class(
      "flex min-h-8 cursor-pointer items-stretch rounded-md pr-1 focus-ring-inset hover:bg-muted/50",
      !options.still && "pointer-coarse:min-h-11",
    )
    .attrs({
      role: "treeitem",
      tabindex: options.focusable ? "0" : "-1",
      "data-row": keyOf(line),
      "data-still": options.still ? "" : undefined,
    })
    .on("focus", OutlineMessage.FocusedRow({ row: keyOf(line) }))
    .on(
      "keydown",
      ({ key, alt, ctrl, meta }) =>
        isRowKey(key) && !alt && !ctrl && !meta
          ? OutlineMessage.PressedKey({ row: keyOf(line), key })
          : undefined,
      { preventDefault: true },
    );

const HeldMark = (h: H, on: boolean, comes: boolean) =>
  Icon(
    h,
    on ? "check" : "minus",
    on
      ? cn("size-3.5", comes ? "text-muted-foreground/60" : "text-success")
      : "size-3 text-muted-foreground/40",
  );

const Notes = (
  h: H,
  outline: Outline,
  id: Permission,
  {
    on,
    comes,
    off,
    reason,
    warns,
    editable,
  }: {
    readonly on: boolean;
    readonly comes: boolean;
    readonly off: boolean;
    readonly reason: string | null;
    readonly warns: string | null;
    readonly editable: boolean;
  },
) => [
  comes ? LockNote(h, "Comes with any access here") : null,
  warns !== null && !off ? h.span.class("text-xs text-warning-foreground").children(warns) : null,
  off || !editable ? null : Beyond(h, id, outline.listed),
  reason === null
    ? null
    : on
      ? h.span
          .class("flex items-center gap-1 text-xs text-warning-foreground")
          .children(Icon(h, "alert", "size-3 shrink-0"), reason)
      : LockNote(h, reason),
];

const PermissionRow = (
  h: H,
  outline: Outline,
  line: PermissionLine,
  props: OutlineProps,
  focusable: boolean,
) => {
  const { id, entry } = line;
  const { editable } = props;
  const comes = outline.comes(id);
  const on = outline.held.has(id) || comes;
  const reason = comes ? null : outline.blocked(id);
  const by = on ? props.through?.find((each) => each.id === id)?.by : undefined;
  const off = !on && reason !== null;
  const tickable = editable && !comes && !off && props.disabled !== true;
  const still = !editable;
  return Row(h, line, { focusable, still })
    .class(!tickable && "cursor-default")
    .attrs({
      "data-permission": id,
      "aria-level": `${line.depth + 1}`,
      "aria-checked": `${on}`,
      "aria-disabled": editable && !tickable ? "true" : undefined,
    })
    .on("click", () => (tickable ? OutlineMessage.ToggledPermission({ id }) : undefined))
    .children(
      editable ? h.span.key("indent").class("w-6 shrink-0").attr("aria-hidden", "true") : null,
      ...Rails(h, line, still),
      Lead(h, still, editable ? Tick(h, on ? "on" : "off", !tickable) : HeldMark(h, on, comes)),
      h.span
        .class(
          "flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 py-1.5 pl-1 text-sm leading-5",
          editable && "pointer-coarse:py-3",
        )
        .children(
          h.span
            .class(!on && "text-foreground/70", (off || comes) && "text-muted-foreground")
            .children(entry.label),
          ...Notes(h, outline, id, {
            on,
            comes,
            off,
            reason,
            warns: editable || on ? entry.warns : null,
            editable,
          }),
          by === undefined ? null : h.span.class("text-xs text-muted-foreground").children(by),
        ),
    );
};

const GroupRow = (
  h: H,
  outline: Outline,
  line: Extract<Line, { readonly kind: "group" }>,
  props: OutlineProps,
  options: { readonly query: string; readonly focusable: boolean },
) => {
  const count = outline.countOf(line.id, options.query);
  const state = stateOf(count);
  // oxlint-disable-next-line alloco/panel-surface -- Row gives it the treeitem role, and the tree hides its children by leaving their rows out.
  return Row(h, line, { focusable: options.focusable, still: false })
    .attrs({
      "aria-level": "1",
      "aria-expanded": `${line.open}`,
      "aria-checked": props.editable
        ? state === "some"
          ? "mixed"
          : `${state === "on"}`
        : undefined,
      "aria-label": `${line.label}, ${count.held} of ${count.total}`,
    })
    .on("click", OutlineMessage.ToggledGroup({ group: line.id }))
    .children(
      Lead(
        h,
        false,
        Icon(
          h,
          "chevronRight",
          cn(
            "size-4 text-muted-foreground duration-200 ease-panel motion-safe:transition-transform",
            line.open && "rotate-90",
          ),
        ),
      ),
      props.editable
        ? Lead(
            h,
            false,
            PlainButton(h)
              .class(
                "flex size-6 items-center justify-center rounded-md hover:bg-foreground/10 pointer-coarse:h-11",
              )
              .attrs({ tabindex: "-1", "aria-hidden": "true" })
              .on("mousedown", () => undefined, { preventDefault: true })
              .onMount(KeepPress())
              .on("click", OutlineMessage.TickedGroup({ group: line.id }))
              .children(Tick(h, state)),
          )
        : null,
      Lead(
        h,
        false,
        Icon(
          h,
          GROUP_ICONS[line.id],
          cn("size-4", state === "off" ? "text-muted-foreground/60" : "text-muted-foreground"),
        ),
      ),
      h.span
        .class(
          "min-w-0 flex-1 truncate py-1.5 pl-1 text-sm leading-5 font-medium pointer-coarse:py-3",
        )
        .children(line.label),
      h.span
        .class(
          "flex shrink-0 items-center text-xs tabular-nums",
          state === "off" ? "text-muted-foreground/70" : "text-muted-foreground",
        )
        .children(`${count.held}/${count.total}`),
    );
};

const linesIn = (outline: Outline, open: ReadonlyArray<GroupId>, query: string) =>
  linesOf(GROUP_IDS, outline.drawn, (group) => open.includes(group), query, outline.scope);

const NoLines = (h: H, props: OutlineProps, wanted: string) =>
  h.p
    .class(
      "text-muted-foreground",
      props.flush === true ? "px-2 text-xs" : "px-4 py-6 text-center text-sm",
    )
    .children(
      Str.isNonEmpty(wanted)
        ? `No permission matches “${wanted}”.`
        : props.heldOnly === true
          ? "Nothing beyond what any access includes."
          : "Nothing to choose here.",
    );

const OutlineFoot = (
  h: H,
  props: OutlineProps,
  tally: { readonly held: number; readonly total: number },
) =>
  props.editable || props.floor === "noted"
    ? h.p
        .class("text-xs text-pretty text-muted-foreground tabular-nums")
        .children(
          props.editable
            ? h.span
                .attr("data-slot", "tally")
                .children(
                  h.span.class("text-foreground").children(`${tally.held}`),
                  ` of ${tally.total} permissions`,
                )
            : null,
          props.editable && props.floor === "noted" ? ". " : null,
          props.floor === "noted" ? FLOOR_NOTE : null,
        )
    : null;

export const PermissionOutline = Html.component({
  name: "PermissionOutline",
  props: OutlineProps,
  model: Schema.Struct({
    open: Schema.Array(GroupName),
    query: Schema.String,
    active: Schema.NullOr(Schema.String),
  }),
  message: OutlineMessage,
  events: OutlineEvents,
}).make({
  init: ($) => ({ open: opensOn($.props), query: "", active: null }),
  update: ($, message) => {
    const outline = outlineOf($.props);
    const change = (ids: ReadonlyArray<Permission>) => {
      if (ids.length === 0 || !$.props.editable) return $.model;
      const next = ids.every((id) => outline.held.has(id)) ? droppedFrom : pickedOn;
      const { held, along } = next(outline.held, ids, outline.along, outline.elsewhere);
      return $.emit(OutlineEvents.Changed({ held: [...held], along: [...along] }));
    };
    const query = $.props.find ?? $.model.query;
    const flip = (group: GroupId) =>
      $.evolve({
        open: (open) =>
          open.includes(group) ? open.filter((each) => each !== group) : [...open, group],
      });
    const tick = (line: Line) => {
      if ($.props.disabled === true) return $.model;
      return change(
        line.kind === "permission"
          ? [line.id].filter(outline.may)
          : inView(line.id, outline.listed, query, outline.scope).filter(outline.may),
      );
    };
    const focus = (line: Line | undefined) =>
      line === undefined
        ? $.model
        : $.evolve({ active: keyOf(line) }).run(
            HtmlCommand.Focus.make({ ref: RowRef.at(keyOf(line)) }).pipe(Command.asNoop),
          );
    return OutlineMessage.match(message, {
      ToggledGroup: ({ group }) => flip(group),
      ClickedFoldAll: ({ open }) => $.evolve({ open }),
      UpdatedQuery: ({ query: next }) => $.evolve({ query: next }),
      ToggledPermission: ({ id }) => change(outline.may(id) ? [id] : []),
      TickedGroup: ({ group }) =>
        change(inView(group, outline.listed, query, outline.scope).filter(outline.may)),
      FocusedRow: ({ row }) => $.evolve({ active: row }),
      PressedKey: ({ row, key }) => {
        const lines = linesIn(outline, $.model.open, query);
        const at = lines.findIndex((each) => keyOf(each) === row);
        const line = lines[at];
        if (line === undefined) return $.model;
        const isGroup = line.kind === "group";
        const moves = {
          ArrowDown: () => focus(lines[at + 1]),
          ArrowUp: () => focus(lines[at - 1]),
          Home: () => focus(lines[0]),
          End: () => focus(lines.at(-1)),
          ArrowRight: () =>
            isGroup ? (line.open ? focus(lines[at + 1]) : flip(line.id)) : $.model,
          ArrowLeft: () =>
            isGroup && line.open
              ? flip(line.id)
              : focus(lines.slice(0, at).findLast((each) => each.depth < line.depth)),
          Enter: () => (isGroup ? flip(line.id) : tick(line)),
          " ": () => tick(line),
        };
        return moves[key]();
      },
    });
  },
  view: (h, { open, query: typed, active }) => {
    const { props } = h;
    const query = props.find ?? typed;
    const outline = outlineOf(props);
    const lines = linesIn(outline, open, query);
    const stop = lines.find((line) => keyOf(line) === active) ?? lines[0];
    const isStop = (line: Line) => stop !== undefined && keyOf(stop) === keyOf(line);
    const shown = GROUP_IDS.filter((group) => inView(group, outline.listed, "").length > 0);
    const unfolded = shown.every((group) => open.includes(group));
    const wanted = query.trim();
    const tally = tallyOf(outline.held, outline.listed, outline.elsewhere);
    const fold = unfolded ? "Fold all" : "Unfold all";
    return h.div.class("flex min-w-0 flex-col gap-2").children(
      props.editable
        ? h.div.class("flex items-center gap-2").children(
            FilterField(h, {
              label: "Filter permissions",
              className: "min-w-0 flex-1",
              value: query,
              onUpdate: (next) => OutlineMessage.UpdatedQuery({ query: next }),
            }),
            ToolbarToggle(h, {
              key: "fold",
              props: {
                label: fold,
                icon: unfolded ? "chevronsDownUp" : "chevronsUpDown",
                className: "ends-row",
                disabled: Str.isNonEmpty(wanted),
              },
              onEmit: {
                Pressed: () => OutlineMessage.ClickedFoldAll({ open: unfolded ? [] : shown }),
              },
            }),
          )
        : null,
      h.div.class(props.flush === true ? "-mx-2 px-1" : "rounded-lg border p-1").children(
        lines.length === 0
          ? NoLines(h, props, wanted)
          : h.div
              .attrs({
                role: "tree",
                "aria-label": props.label,
                "aria-multiselectable": props.editable ? "true" : undefined,
              })
              .children(
                lines.map((line) =>
                  line.kind === "group"
                    ? Fold(h, {
                        key: keyOf(line),
                        open: line.open,
                        onToggle: () => OutlineMessage.ToggledGroup({ group: line.id }),
                        root: h.div.attr("role", "none"),
                        head: () => [
                          GroupRow(h, outline, line, props, { query, focusable: isStop(line) }),
                        ],
                        children: [
                          h.div
                            .attrs({ role: "group", "aria-label": line.label })
                            .children(
                              linesOf(
                                [line.id],
                                outline.drawn,
                                () => true,
                                query,
                                outline.scope,
                              ).map((row) =>
                                row.kind === "permission"
                                  ? PermissionRow(h, outline, row, props, isStop(row))
                                  : null,
                              ),
                            ),
                        ],
                      })
                    : null,
                ),
              ),
      ),
      OutlineFoot(h, props, tally),
    );
  },
});
