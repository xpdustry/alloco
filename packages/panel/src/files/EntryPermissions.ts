import { FileMode, type Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";

export interface PermissionsView {
  readonly summary: string;
  readonly symbols: string;
  readonly classes: ReadonlyArray<{ readonly who: string; readonly rights: string }>;
}

const rightsOf = (bits: string, directory: boolean) => {
  const labels = directory
    ? ["List", bits.includes("x") ? "write" : "write (requires enter)", "enter"]
    : ["Read", "write", "run"];
  const held = labels.filter((_, index) => bits[index] !== "-").join(", ");
  return held === "" ? "None" : `${held.charAt(0).toUpperCase()}${held.slice(1)}`;
};

const summaryOf = (symbols: string, directory: boolean) => {
  const group = symbols.slice(3, 6);
  const others = symbols.slice(6);
  if (symbols === "---------") return "No access";
  if (group === "---" && others === "---") return "Owner only";
  if (directory && [others, group].some((bits) => bits.includes("w") && !bits.includes("x")))
    return "Custom";
  if (others.includes("w")) return "Others can write";
  if (group.includes("w")) return "Group can write";
  if (others === "r-x") return directory ? "Others can browse" : "Others can run";
  if (others === "r--") return directory ? "Others can list" : "Others can read";
  if (others !== "---") return "Custom";
  if (group === "r-x") return directory ? "Group can browse" : "Group can run";
  if (group === "r--") return directory ? "Group can list" : "Group can read";
  return "Custom";
};

export const permissionsOf = ({
  mode,
  type,
}: Pick<Files.FileEntry, "mode" | "type">): PermissionsView | null => {
  const bits = FileMode.parseOctal(mode);
  if (bits === undefined) return null;
  const symbols = FileMode.toSymbolic(bits);
  const directory = type === "directory";
  return {
    summary: type === "symlink" ? "Link mode" : summaryOf(symbols, directory),
    symbols,
    classes: ["Owner", "Group", "Others"].map((who, index) => ({
      who,
      rights: rightsOf(symbols.slice(index * 3, index * 3 + 3), directory),
    })),
  };
};

type Entry = Pick<Files.FileEntry, "name" | "mode" | "type">;

export const EntryPermissions = <M>(h: Html.H<M>, entry: Entry) => {
  const permissions = permissionsOf(entry);
  if (permissions === null) return h.span("Unavailable");
  const { summary, symbols, classes } = permissions;
  return InfoPopover(h, {
    key: `permissions-${entry.name}`,
    props: { align: "end" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "relative -ml-1.5 inline-flex h-8 items-center gap-1 rounded-md px-1.5 whitespace-nowrap focus-ring after:absolute after:inset-x-0 after:-inset-y-1 hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground @max-lg:-my-1.5 @max-lg:h-7 @max-lg:after:top-0 @max-lg:after:-bottom-0.5",
            ),
          })
          .attrs({ "aria-label": `Permissions for ${entry.name}, ${summary}` })
          .children(summary, Icon(h, "info", "size-3.5")),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(INFO_POPUP.panel, "gap-3 text-sm"))
              .attr("data-slot", "popover-content")
              .children(
                h.div.children(
                  popover.title(h.h2.class("font-medium")).children("Basic Linux permissions"),
                  h.p
                    .class("mt-0.5 text-xs wrap-anywhere text-muted-foreground")
                    .children(entry.name),
                ),
                h.dl
                  .class("grid grid-cols-3 gap-x-4 gap-y-1.5 text-xs")
                  .children(
                    classes.map(({ who, rights }) =>
                      h.div
                        .key(who)
                        .class("contents")
                        .children(
                          h.dt.class("text-muted-foreground").children(who),
                          h.dd.class("col-span-2").children(rights),
                        ),
                    ),
                  ),
                entry.type === "symlink"
                  ? h.p
                      .class("text-xs text-muted-foreground")
                      .children("The link target has its own permissions.")
                  : null,
                h.div
                  .class(
                    "flex items-center justify-between border-t pt-2.5 font-mono text-xs text-muted-foreground",
                  )
                  .children(h.code(symbols), h.code(entry.mode)),
              ),
          ),
        ) ?? null,
      ),
  });
};
