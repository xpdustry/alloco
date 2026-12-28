import type { Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { type Gate } from "../api/accessGates.ts";
import { jsonText } from "../browser/jsonText.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { DataSize } from "../ui/DataSize.ts";
import { FileName } from "../ui/FileName.ts";
import { plural } from "../ui/format.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { EntryPermissions } from "./EntryPermissions.ts";
import { FileGlyph, FileMark } from "./FileGlyph.ts";
import {
  type FolderSort,
  hasSize,
  isExtractable,
  type SortKey,
  whyNotCompressible,
  whyNotDownloadable,
} from "./fileListing.ts";
import { joinPath } from "./filePaths.ts";
import { FolderAsking, FolderMessage } from "./folderProtocol.ts";

type Entry = Files.FileEntry;
type Element = Html.H<FolderMessage>;

const ORDERS: ReadonlyArray<{
  readonly value: string;
  readonly label: string;
  readonly sort: FolderSort | null;
}> = [
  { value: "first", label: "Name, A to Z", sort: null },
  { value: "name", label: "Name, Z to A", sort: { by: "name", descending: true } },
  { value: "newest", label: "Newest first", sort: { by: "modified", descending: true } },
  { value: "oldest", label: "Oldest first", sort: { by: "modified", descending: false } },
  { value: "largest", label: "Largest first", sort: { by: "size", descending: true } },
  { value: "smallest", label: "Smallest first", sort: { by: "size", descending: false } },
];

const FIRST = { value: "first", label: "Name, A to Z", sort: null };

const orderOf = (sort: FolderSort | null) =>
  ORDERS.find((each) => each.sort?.by === sort?.by && each.sort?.descending === sort?.descending) ??
  FIRST;

export const sortFor = (value: string) => ORDERS.find((each) => each.value === value)?.sort ?? null;

/** A phone's rows have no headings, so this says how they are sorted and changes it. */
export const SortBar = (h: Element, sort: FolderSort | null, covered: boolean) => {
  const current = orderOf(sort);
  return h.div
    .key("order")
    .class("hidden h-11.25 shrink-0 items-center border-b px-2 phone:@max-lg:flex")
    .attr("inert", covered ? "" : undefined)
    .children(
      Menu(h, {
        key: "menu",
        props: {
          label: `Sort: ${current.label}`,
          align: "start",
          look: "touch-target relative inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground focus-ring hover:bg-muted aria-expanded:bg-muted aria-expanded:text-foreground",
          entries: ORDERS.map(({ value, label }) => ({
            value,
            label,
            ticked: value === current.value,
          })),
        },
        onEmit: { Picked: ({ value }) => FolderMessage.PickedOrder({ value }) },
        slots: { trigger: [FileMark(h, "sort", "size-3.5"), current.label], footer: null },
      }),
    );
};

const CheckBox = (
  h: Element,
  options: {
    readonly label: string;
    readonly state: "on" | "off" | "mixed";
    readonly touch?: string;
    readonly onToggle: (shift: boolean) => FolderMessage;
  },
) =>
  h.span.class("relative flex size-4 shrink-0").children(
    h.input
      .class(
        "relative size-4 appearance-none rounded-[4px] border border-foreground/25 transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 checked:border-primary checked:bg-primary focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 dark:not-checked:bg-input/30 pointer-coarse:after:-inset-3.75",
        options.state === "mixed" && "border-primary bg-primary dark:not-checked:bg-primary",
        options.touch,
      )
      .attrs({
        type: "checkbox",
        "aria-label": options.label,
        "aria-checked": options.state === "mixed" ? "mixed" : undefined,
      })
      .checked(options.state === "on")
      .on("mousedown", ({ shift }) => (shift ? FolderMessage.PressedText() : undefined), {
        preventDefault: true,
      })
      .on("click", ({ shift }) => options.onToggle(shift)),
    options.state === "off"
      ? null
      : h.span
          .class(
            "pointer-events-none absolute inset-0 grid place-content-center text-primary-foreground",
          )
          .children(
            options.state === "on"
              ? Icon(h, "check", "size-3.5")
              : FileMark(h, "mixed", "size-3.5"),
          ),
  );

const entryActions = (
  entry: Entry,
  { allowed, reason }: Gate,
  extracting: boolean,
): ReadonlyArray<MenuEntry> => {
  const only = (when: boolean, action: MenuEntry) => (when ? [action] : []);
  const changes = {
    disabled: !allowed,
    ...(allowed || reason === null ? {} : { note: reason }),
  };
  return [
    ...only(whyNotDownloadable([entry]) === null, {
      value: "download",
      label: "Download",
      icon: "download",
    }),
    { value: "copy", label: "Copy path", icon: "copy" },
    ...only(isExtractable(entry), {
      value: "extract",
      label: extracting ? "Extracting…" : "Extract here",
      icon: "archive",
      disabled: !allowed || extracting,
    }),
    ...only(whyNotCompressible([entry]) === null, {
      value: "compress",
      label: "Compress…",
      icon: "archive",
      disabled: !allowed,
    }),
    { value: "rename", label: "Rename…", icon: "edit", disabled: !allowed },
    { value: "move", label: "Move to…", icon: "move", disabled: !allowed },
    { value: "delete", label: "Delete…", icon: "trash", danger: true, ...changes },
  ];
};

const CELL = "h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11";

interface RowLook {
  readonly selected: boolean;
  readonly modes: boolean;
  readonly extracting: boolean;
  readonly over: boolean;
  readonly dragged: boolean;
  readonly landed: boolean;
}

const LOOK_KEYS = ["selected", "modes", "extracting", "over", "dragged", "landed"] as const;

const packed = (look: RowLook) => LOOK_KEYS.filter((key) => look[key]).join(" ");

const EntryRow = (
  h: Element,
  entry: Entry,
  folder: string,
  drag: string,
  write: Gate,
  look: string,
) => {
  const is = (key: (typeof LOOK_KEYS)[number]) => look.split(" ").includes(key);
  const path = joinPath(folder, entry.name);
  return h.tr
    .key(entry.name)
    .class(
      "relative border-b border-border/60 last:border-b-0 hover:bg-accent/40 data-dragged:opacity-50 data-landed:not-data-over:animate-landed data-over:bg-primary/15 data-over:outline-2 data-over:-outline-offset-2 data-over:outline-primary data-selected:not-data-over:bg-primary/8 motion-safe:transition-colors @max-lg:flex @max-lg:flex-wrap @max-lg:items-center @max-lg:gap-x-3 @max-lg:gap-y-1.5 @max-lg:py-2 @max-lg:pr-14 @max-lg:pl-19 @max-xs:gap-x-1 @max-xs:pr-12 @max-lg:[&>td]:h-auto @max-lg:[&>td]:px-0",
    )
    .attrs({
      draggable: drag === "" ? undefined : "true",
      "data-drag": drag === "" ? undefined : drag,
      "data-drop": entry.type === "directory" ? path : undefined,
      "data-selected": is("selected") ? "true" : undefined,
      "data-over": is("over") ? "true" : undefined,
      "data-dragged": is("dragged") ? "true" : undefined,
      "data-landed": is("landed") ? "true" : undefined,
    })
    .children(
      h.td
        .class(
          CELL,
          "relative z-10 pr-0! @max-lg:absolute @max-lg:top-1/2 @max-lg:left-4 @max-lg:-translate-y-1/2",
        )
        .children(
          CheckBox(h, {
            label: `Select ${entry.name}`,
            state: is("selected") ? "on" : "off",
            touch: "pointer-coarse:after:-right-5 pointer-coarse:after:-left-2.5",
            onToggle: (extend) => FolderMessage.ToggledEntry({ name: entry.name, extend }),
          }),
        ),
      h.td.class(CELL, "min-w-0 @max-lg:basis-full").children(
        h.div.class("flex min-w-0 items-center gap-3").children(
          PlainButton(h)
            .class(
              "flex min-w-0 items-center gap-2 rounded-sm text-left font-mono text-xs focus-ring after:absolute after:inset-0 hover:underline @max-lg:font-sans @max-lg:text-sm @max-lg:font-medium",
            )
            .attrs({
              "aria-label": entry.managed === undefined ? entry.name : undefined,
            })
            .on("mousedown", ({ shift }) => (shift ? FolderMessage.PressedText() : undefined), {
              preventDefault: true,
            })
            .on("click", ({ shift, ctrl, meta }) =>
              FolderMessage.ClickedEntry({ entry, extend: shift, picks: shift || ctrl || meta }),
            )
            .children(
              FileGlyph(
                h,
                entry,
                "@max-lg:absolute @max-lg:top-1/2 @max-lg:left-11 @max-lg:size-5 @max-lg:-translate-y-1/2",
              ),
              FileName(h, entry.name, entry.type !== "file"),
              entry.managed === undefined
                ? null
                : Badge(h, { variant: "outline", size: "sm" }).children("Managed"),
            ),
          is("extracting")
            ? h.span
                .class(
                  "flex shrink-0 animate-grace-in items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground opacity-0",
                )
                .attr("role", "status")
                .children(Spinner(h, "size-3"), "Extracting…")
            : null,
        ),
      ),
      is("modes")
        ? h.td
            .class(CELL, "text-xs text-muted-foreground @max-lg:order-1")
            .children(EntryPermissions(h, entry))
        : null,
      h.td
        .class(
          CELL,
          "text-xs text-muted-foreground @max-lg:empty:hidden pointer-coarse:pointer-events-none",
        )
        .children(
          hasSize(entry)
            ? h.span
                .class("relative pointer-coarse:[&_button]:no-underline")
                .children(DataSize(h, { key: "size", bytes: entry.size }))
            : null,
        ),
      h.td
        .class(
          cn(
            CELL,
            "text-xs whitespace-nowrap text-muted-foreground pointer-coarse:pointer-events-none pointer-coarse:[&_button]:no-underline",
            is("modes") && "@max-md:hidden",
          ),
        )
        .children(RelativeTime(h, { key: "modified", props: { at: entry.modifiedAt } })),
      h.td
        .class(
          CELL,
          "relative text-right @max-lg:absolute @max-lg:top-1/2 @max-lg:right-1.5 @max-lg:-translate-y-1/2",
        )
        .children(
          Menu(h, {
            key: `actions-${entry.name}`,
            props: {
              label: `Actions for ${entry.name}`,
              look: buttonLook({ variant: "ghost", size: "icon-sm" }),
              entries: entryActions(entry, write, is("extracting")),
            },
            onEmit: {
              Picked: ({ value }) => FolderMessage.PickedEntryAction({ action: value, entry }),
            },
            slots: { trigger: [Icon(h, "more")], footer: null },
          }),
        ),
    );
};

const SORTS = [
  { by: "size", label: "Size", className: "w-24" },
  { by: "modified", label: "Modified", className: "w-25" },
] as const satisfies ReadonlyArray<{ by: SortKey; label: string; className: string }>;

const HEAD =
  "sticky top-screen z-10 column-head bg-card cell-inset text-left whitespace-nowrap after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border phone:in-[[data-panel-page]]:bg-background";

const SortHead = (
  h: Element,
  { by, label, className }: { by: SortKey; label: string; className?: string },
  sort: FolderSort | null,
  covered: boolean,
) => {
  const direction = sort?.by !== by ? "unsorted" : sort.descending ? "descending" : "ascending";
  return h.th
    .key(by)
    .class(cn(HEAD, className))
    .attrs({
      scope: "col",
      "aria-sort": covered ? undefined : direction === "unsorted" ? "none" : direction,
    })
    .children(
      covered
        ? h.span(label)
        : PlainButton(h)
            .class(
              "-mx-1.5 inline-flex h-7 items-center gap-1 rounded-sm px-1.5 focus-ring hover:bg-accent/60 hover:text-foreground motion-safe:transition-colors pointer-coarse:h-11",
              direction !== "unsorted" && "text-foreground",
            )
            .on("click", FolderMessage.ClickedSort({ by }))
            .children(
              label,
              FileMark(h, direction, cn("size-3", direction === "unsorted" && "opacity-40")),
            ),
    );
};

export const FolderTable = (
  h: Element,
  options: {
    readonly folder: string;
    readonly rows: ReadonlyArray<Entry>;
    readonly selected: ReadonlySet<string>;
    readonly sort: FolderSort | null;
    readonly modes: boolean;
    readonly write: Gate;
    readonly extracting: ReadonlyArray<string>;
    readonly dragged: ReadonlyArray<string>;
    readonly over: string | null;
    readonly landed: ReadonlyArray<string>;
  },
) => {
  const { folder, rows, selected, sort, modes, write } = options;
  const covered = selected.size > 0;
  const together = jsonText([...selected].map((name) => joinPath(folder, name)));
  const dragOf = (name: string) => {
    if (!write.allowed) return "";
    return selected.has(name) ? together : jsonText([joinPath(folder, name)]);
  };
  return h.table
    .key("table")
    .class(
      "w-full table-fixed border-collapse text-sm @max-lg:compact-sort phone:@max-lg:[&>thead]:hidden",
    )
    .children(
      h.thead.children(
        h.tr.children(
          h.th
            .key("select")
            .class(cn(HEAD, "w-10 pr-0 @max-lg:hidden! pointer-coarse:w-13 pointer-coarse:pl-5"))
            .attr("scope", "col")
            .children(
              CheckBox(h, {
                label: "Select all",
                state: !covered ? "off" : selected.size === rows.length ? "on" : "mixed",
                onToggle: () =>
                  selected.size === rows.length
                    ? FolderMessage.ClearedSelection()
                    : FolderMessage.SelectedAll(),
              }),
            ),
          SortHead(h, { by: "name", label: "Name" }, sort, covered),
          modes
            ? h.th
                .key("modes")
                .class(cn(HEAD, "w-36 @max-lg:sr-only"))
                .attr("scope", "col")
                .children("Permissions")
            : null,
          SORTS.map((column) => SortHead(h, column, sort, covered)),
          h.th
            .key("actions")
            .class(cn(HEAD, "w-14 @max-lg:sr-only pointer-coarse:w-16"))
            .attr("scope", "col")
            .children(h.span.class("sr-only").children("Actions")),
        ),
      ),
      h.tbody
        .class("isolate")
        .attr("data-slot", "folder-rows")
        .children(
          rows.map((entry) => {
            const path = joinPath(folder, entry.name);
            const inside = (each: string) => each.startsWith(`${path}/`);
            return h.lazy(
              EntryRow,
              entry,
              folder,
              dragOf(entry.name),
              write,
              packed({
                selected: selected.has(entry.name),
                modes,
                extracting: options.extracting.includes(path),
                over: entry.type === "directory" && options.over === path,
                dragged: options.dragged.includes(path),
                landed:
                  options.landed.includes(path) ||
                  (entry.type === "directory" && options.landed.some(inside)),
              }),
            );
          }),
        ),
    );
};

/** Lies over the headings. At the bottom, notices would cover it. */
export const SelectionBar = (
  h: Element,
  entries: ReadonlyArray<Entry>,
  total: number,
  write: Gate,
) => {
  const refusalOf = (reason: string | null): Gate =>
    reason === null
      ? { state: "allowed", allowed: true, reason: null, missing: [] }
      : { state: "denied", allowed: false, reason, missing: [] };
  const action = (options: {
    readonly name: string;
    readonly label: string;
    readonly icon: IconName;
    readonly gate: Gate;
    readonly press: FolderMessage;
    readonly danger?: boolean;
  }) =>
    GatedButton(h, {
      key: options.name,
      props: {
        label: options.label,
        name: `${options.name} selected`,
        icon: options.icon,
        gate: options.gate,
        size: "toolbar",
        variant: options.danger === true ? "destructive" : "ghost",
        className:
          options.danger === true ? "@max-lg:w-8 @max-lg:px-0" : "@max-2xl:w-8 @max-2xl:px-0",
        labelClass: options.danger === true ? "@max-lg:hidden" : "@max-2xl:hidden",
      },
      onEmit: { Pressed: () => options.press },
    });
  const packable = refusalOf(whyNotCompressible(entries));
  return h.div
    .key("selection")
    .class(
      "absolute inset-x-0 top-0 z-20 flex h-9 items-center gap-x-1 border-b bg-card px-2 text-xs @max-xs:gap-x-0 @max-xs:px-1 phone:in-[[data-panel-page]]:bg-background @lg:left-10 pointer-coarse:h-11.25",
    )
    .attrs({ role: "group", "aria-label": "Selected items" })
    .children(
      h.span
        .class("px-1 whitespace-nowrap tabular-nums")
        .attr("role", "status")
        .children(`${entries.length}`, h.span.class("@max-lg:sr-only").children(" selected")),
      entries.length === total
        ? null
        : Button(h, {
            variant: "ghost",
            size: "toolbar",
            label: "Select all",
            className: "font-normal @lg:hidden",
            onPress: FolderMessage.SelectedAll(),
            children: [
              h.span.class("@max-sm:hidden").children("Select all"),
              h.span.class("@sm:hidden").children("All"),
            ],
          }),
      h.span.class("flex-1 @lg:hidden"),
      action({
        name: "Download",
        label: "Download",
        icon: "download",
        gate: refusalOf(whyNotDownloadable(entries)),
        press: FolderMessage.ClickedDownload({ entries }),
      }),
      action({
        name: "Move",
        label: "Move to…",
        icon: "move",
        gate: write,
        press: FolderMessage.Asked({ asking: FolderAsking.Move({ entries }) }),
      }),
      action({
        name: "Compress",
        label: "Compress…",
        icon: "archive",
        gate: write.allowed ? packable : write,
        press: FolderMessage.Asked({ asking: FolderAsking.Compress({ entries }) }),
      }),
      action({
        name: "Delete",
        label: "Delete",
        icon: "trash",
        gate: write,
        danger: true,
        press: FolderMessage.Asked({ asking: FolderAsking.Delete({ entries }) }),
      }),
      h.span.class("flex-1 @max-lg:hidden"),
      Button(h, {
        variant: "ghost",
        size: "toolbar-icon",
        label: "Clear selection",
        onPress: FolderMessage.ClearedSelection(),
        children: [Icon(h, "close")],
      }),
    );
};

export const DotToggle = (h: Element, dotted: boolean, dotCount: number) =>
  Button(h, {
    variant: "ghost",
    size: "toolbar",
    className: "font-normal",
    label: `${dotted ? "Hide" : "Show"} ${plural(dotCount, "hidden item")}`,
    pressed: dotted,
    onPress: FolderMessage.ToggledDotted(),
    children: [
      Icon(h, dotted ? "eye" : "eyeOff"),
      dotted ? `Hide ${dotCount}` : `${dotCount} hidden`,
    ],
  });

export const FolderFooter = (
  h: Element,
  options: {
    readonly count: number;
    readonly dotted: boolean;
    readonly dotCount: number;
    readonly modes: boolean;
  },
) =>
  h.div
    .key("footer")
    .class(
      "flex min-h-11 shrink-0 flex-wrap items-center gap-x-1 border-t px-2 text-xs text-muted-foreground phone:pl-3",
    )
    .children(
      h.span.class("px-1 tabular-nums").children(plural(options.count, "item")),
      options.dotCount === 0 ? null : DotToggle(h, options.dotted, options.dotCount),
      h.span.class("ml-auto").children(
        Button(h, {
          variant: options.modes ? "secondary" : "ghost",
          size: "toolbar",
          className: "font-normal",
          label: "Show permissions",
          pressed: options.modes,
          onPress: FolderMessage.ToggledModes(),
          children: [Icon(h, "shieldCheck"), "Permissions"],
        }),
      ),
    );
