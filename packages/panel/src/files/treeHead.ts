import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { PaneBar } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import type { FileFilter, Notable } from "./fileNotables.ts";
import { pathsOf } from "./fileNotables.ts";
import { FilesMessage, type FilesModel, ManagedAsking } from "./filesProtocol.ts";

type H = Html.H<FilesMessage>;

const FILTERS = [
  { filter: "pinned", icon: "pin", label: "pinned files" },
  { filter: "managed", icon: "filePen", label: "managed files" },
  { filter: "keys", icon: "key", label: "files with managed keys" },
] as const satisfies ReadonlyArray<{
  readonly filter: FileFilter;
  readonly icon: IconName;
  readonly label: string;
}>;

const ICON_SM = "size-7 rounded-[min(var(--radius-md),12px)] pointer-coarse:size-9";

const managedEntries = ({ allowed, reason }: Gate): ReadonlyArray<MenuEntry> => {
  const refused = allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };
  return [
    { value: "managed", label: "New managed file…", icon: "filePen", ...refused },
    { value: "keys", label: "Manage keys in a file…", icon: "key", ...refused },
  ];
};

export const askedIn = (action: string, folder: string | null) =>
  FilesMessage.AskedManaged({
    asking:
      action === "keys"
        ? ManagedAsking.Keys({
            target: folder === null ? "" : `${folder.replace(/\/$/u, "")}/`,
            fixed: false,
          })
        : ManagedAsking.File({ folder }),
  });

export const ManageMenu = (h: H, manage: Gate, folder: string | null) =>
  Menu(h, {
    key: "manage",
    props: {
      label: folder === null ? "Add managed file or keys" : "Manage in this folder",
      ...(folder === null
        ? {
            look: buttonLook({ variant: "ghost", size: "toolbar-icon" }),
            attrs: { "data-compact-control": "toolbar-icon" },
          }
        : { ghost: true }),
      align: "end",
      entries: managedEntries(manage),
    },
    onEmit: { Picked: ({ value }) => askedIn(value, folder) },
    slots: { trigger: folder === null ? [Icon(h, "plus")] : null, footer: null },
  });

const FilterChips = (h: H, notables: ReadonlyArray<Notable>, current: FileFilter) =>
  h.span.class("ml-auto flex flex-wrap items-center gap-0.5 pointer-coarse:min-h-11").children(
    FILTERS.map(({ filter, icon, label }) => {
      const count = pathsOf(notables, filter).length;
      const on = current === filter;
      return count === 0 && !on
        ? null
        : ToolbarToggle(h, {
            key: filter,
            props: {
              label: `Show only ${label} (${count})`,
              tip: on ? "Show all files" : `Show only ${label}`,
              icon,
              iconClass: "size-3",
              detail: `${count}`,
              pressed: on,
              small: true,
              className: cn(
                "h-6 w-auto gap-1 rounded-[min(var(--radius-md),10px)] px-1 font-mono text-xs tabular-nums pointer-coarse:h-11 pointer-coarse:min-w-11",
                on && "bg-secondary text-secondary-foreground",
              ),
            },
            onEmit: { Pressed: () => FilesMessage.PickedFilter({ filter: on ? "all" : filter }) },
          });
    }),
  );

export const TreeHead = (
  h: H,
  model: FilesModel,
  options: { readonly notables: ReadonlyArray<Notable>; readonly manage: Gate },
) =>
  [
    PaneBar(h, "gap-1 phone:gap-0")
      .key("find")
      .children(
        Button(h, {
          variant: "ghost",
          size: "toolbar-icon",
          className: "@xl/files:hidden",
          label: "Return to current file or folder",
          onPress: FilesMessage.ShowedPane({ paned: true }),
          children: [Icon(h, "chevronLeft")],
        }),
        FilterField(h, {
          label: "Find a file in open folders",
          placeholder: "Find a file",
          className: "flex-1",
          value: model.needle,
          onUpdate: (needle) => FilesMessage.ChangedNeedle({ needle }),
        }),
        ManageMenu(h, options.manage, null),
      ),
    h.div
      .key("explorer")
      .class(
        "flex min-h-9 shrink-0 flex-wrap items-center justify-end gap-x-1 border-b pr-2 pl-3 text-xs text-muted-foreground pointer-coarse:min-h-11 phone:pr-1 phone:pl-4",
      )
      .children(
        h.span.class("font-medium").children("Explorer"),
        FilterChips(h, options.notables, model.filter),
        h.div
          .class("flex items-center gap-1 pointer-coarse:min-h-11 pointer-coarse:gap-2")
          .children(
            ToolbarToggle(h, {
              key: "dotted",
              props: {
                label: "Show hidden files",
                tip: model.dotted ? "Hide hidden files" : "Show hidden files",
                icon: model.dotted ? "eye" : "eyeOff",
                pressed: model.dotted,
                small: true,
                className: cn(ICON_SM, model.dotted && "bg-secondary text-secondary-foreground"),
              },
              onEmit: { Pressed: () => FilesMessage.PickedDotted({ on: !model.dotted }) },
            }),
            ToolbarToggle(h, {
              key: "fold",
              props: {
                label: "Collapse all folders",
                icon: "foldAll",
                small: true,
                className: ICON_SM,
              },
              onEmit: { Pressed: () => FilesMessage.ClickedFold() },
            }),
            ToolbarToggle(h, {
              key: "hide",
              props: {
                label: "Hide explorer",
                icon: "sidebarClose",
                small: true,
                className: cn(ICON_SM, "@max-xl/files:hidden"),
                attrs: { "data-explorer-toggle": "hide" },
              },
              onEmit: { Pressed: () => FilesMessage.ClickedTree() },
            }),
          ),
      ),
  ] as const;

/** The way back to the tree from the pane's own header. */
export const TreeToggle = (h: H, shown: boolean) =>
  h.span
    .key("tree-toggle")
    .class("contents")
    .children(
      Button(h, {
        variant: "ghost",
        size: "toolbar-icon",
        className: "@xl/files:hidden",
        label: "Show file tree",
        onPress: FilesMessage.ShowedPane({ paned: false }),
        children: [Icon(h, "tree")],
      }),
      shown
        ? null
        : ToolbarToggle(h, {
            key: "show",
            props: {
              label: "Show explorer",
              icon: "sidebarOpen",
              className: "@max-xl/files:hidden",
              attrs: { "data-explorer-toggle": "show" },
            },
            onEmit: { Pressed: () => FilesMessage.ClickedTree() },
          }),
    );
