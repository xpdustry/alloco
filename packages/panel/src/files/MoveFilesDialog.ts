import { Files, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { plural } from "../ui/format.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { FileGlyph } from "./FileGlyph.ts";
import { sortEntries } from "./fileListing.ts";
import { joinPath, mountAt, movesInto, parentOf } from "./filePaths.ts";
import { ListFiles } from "./filesApi.ts";

const MoveMessage = UiSchema.TaggedEnum({
  Opened: {},
  OpenedFolder: { path: Schema.String },
  ClickedMove: { moves: Schema.Array(Files.FileRename) },
  ClickedClose: {},
});

const MoveEvents = UiSchema.TaggedEnum({
  Picked: { moves: Schema.Array(Files.FileRename) },
  Closed: {},
});

export const MoveFilesDialog = Html.component({
  name: "MoveFilesDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    unitId: Ids.UnitId,
    folder: Schema.String,
    names: Schema.Array(Schema.String),
    mounts: Files.FileRoots.fields.mounts,
  }),
  model: Schema.Struct({
    at: Schema.String,
    /** Goes on reading what it shows while it closes. */
    asked: Schema.Boolean,
  }),
  message: MoveMessage,
  events: MoveEvents,
  queries: {
    listing: {
      query: ListFiles,
      args: ({ props, model }) =>
        model.asked ? { params: { unitId: props.unitId }, query: { path: model.at } } : undefined,
    },
  },
}).make({
  init: ($) => ({ at: $.props.folder, asked: $.props.open }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? MoveMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ at: $.props.folder, asked: true }),
    OpenedFolder: ($, { path }) => $.evolve({ at: path }),
    ClickedMove: ($, { moves }) => $.emit(MoveEvents.Picked({ moves })),
    ClickedClose: ($) => $.emit(MoveEvents.Closed()),
  },
  view: (h, { at }) => {
    const { open, folder, names, mounts } = h.props;
    const paths = names.map((name) => joinPath(folder, name));
    const moves = movesInto(mounts, paths, at);
    const root = mountAt(mounts, at)?.target ?? at;
    const { listing } = h.queries;
    const folders = AsyncResult.isSuccess(listing)
      ? sortEntries(
          listing.value.entries.filter(({ type }) => type === "directory"),
          null,
        )
      : [];
    return Dialog(h, {
      open,
      title: `Move ${names.length === 1 ? names[0] : plural(names.length, "item")}`,
      description: "Open the folder to move to. Nothing there is replaced.",
      onClose: MoveMessage.ClickedClose(),
      body: () => [
        h.div
          .class("overflow-hidden rounded-md border")
          .attrs({ role: "group", "aria-label": "Folder to move to" })
          .children(
            h.div.class("flex min-h-11 items-center gap-1 border-b px-2").children(
              Button(h, {
                variant: "ghost",
                size: "toolbar-icon",
                label: "Parent folder",
                disabled: at === root,
                onPress: MoveMessage.OpenedFolder({ path: parentOf(at) }),
                children: [Icon(h, "chevronLeft")],
              }),
              h.span
                .class("min-w-0 flex-1 font-mono text-xs wrap-anywhere")
                .attr("role", "status")
                .children(at),
            ),
            h.div.class("h-64 overflow-y-auto p-1").children(
              AsyncResult.isFailure(listing)
                ? ProblemBanner(h, { error: listing.cause })
                : !AsyncResult.isSuccess(listing) || listing.waiting
                  ? h.div
                      .class("grid h-full place-items-center")
                      .children(Spinner(h, "text-muted-foreground"))
                  : [
                      ...folders.map(({ name }) => {
                        const path = joinPath(at, name);
                        return PlainButton(h)
                          .key(name)
                          .class(
                            "flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm focus-ring-inset hover:bg-muted disabled:pointer-events-none disabled:opacity-50 pointer-coarse:min-h-11",
                          )
                          .disabled(paths.includes(path))
                          .on("click", MoveMessage.OpenedFolder({ path }))
                          .children(
                            FileGlyph(h, { type: "directory" }),
                            h.span.class("min-w-0 flex-1 truncate").children(name),
                            Icon(h, "chevronRight", "text-muted-foreground"),
                          );
                      }),
                      folders.length > 0
                        ? null
                        : h.p
                            .key("empty")
                            .class("px-2 py-3 text-xs text-muted-foreground")
                            .children("No folders in here."),
                      listing.value.truncated
                        ? h.p
                            .key("truncated")
                            .class("px-2 py-3 text-xs text-muted-foreground")
                            .children(
                              "This folder has too many items to list. Some folders may be missing.",
                            )
                        : null,
                    ],
            ),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog),
        Button(h, {
          variant: "default",
          disabled: moves === null || !AsyncResult.isSuccess(listing) || listing.waiting,
          onPress: MoveMessage.ClickedMove({ moves: moves ?? [] }),
          children: ["Move here"],
        }),
      ],
    });
  },
});
