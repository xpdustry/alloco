import { Ids, Mods } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, gateOf, type Gate } from "../account/shared/accessGates.ts";
import { RowMenu } from "../account/shared/RowMenu.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { searchFor } from "../files/filesPlace.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { sectionColumn, UnitSectionRead } from "../unit-sections/UnitSectionRead.ts";
import { ModBrowser } from "./ModBrowser.ts";
import { ModIcon } from "./ModIcon.ts";
import { ChangeMods, CheckModUpdates, iconOf, ListMods, ModsLive } from "./modsApi.ts";

const Removing = Schema.Struct({
  file: Schema.String,
  change: Mods.ModChange,
  name: Schema.String,
  sourced: Schema.Boolean,
  on: Schema.Boolean,
});

const Message = UiSchema.TaggedEnum({
  ClickedRetry: {},
  Browsing: { open: Schema.Boolean },
  Asked: { change: Mods.ModChange, name: Schema.String },
  AskedRemove: { row: Schema.NullOr(Removing) },
  Settled: {
    key: Schema.String,
    problem: Schema.NullOr(Problem),
    notice: Schema.NullOr(Schema.String),
  },
  ClickedCheck: {},
  Checked: { newer: Schema.Int },
});
type H = Html.H<typeof Message.Type>;

const Model = Schema.Struct({
  browsing: Schema.Boolean,
  /** Files and repositories with a change in flight, and `check` while the mod list is read. */
  pending: Schema.Array(Schema.String),
  removing: Schema.NullOr(Removing),
  problem: Schema.NullOr(Problem),
  notice: Schema.NullOr(Schema.String),
  /** How many mods the mod list has another version of, after a check that worked. */
  checked: Schema.NullOr(Schema.Int),
});

const CHECK = "check";
const baseOf = (file: string) => file.replace(/\.disabled$/u, "");
const keyOf = (change: Mods.ModChange) =>
  change.action === "install" ? change.repo : change.path.slice(change.path.lastIndexOf("/") + 1);
const writeOf = (unit: Ids.UnitId) => ({ action: "files.write", targets: { unit } }) as const;

const badge = (h: H, variant: "secondary" | "warning" | "destructive" | "info", text: string) =>
  Badge(h, { variant, size: "sm" }).children(text);

const Badges = (h: H, mod: Mods.InstalledMod) => {
  const update = mod.source?.update ?? null;
  const reach = mod.reach === "players" ? "Players need it" : "Players do not need it";
  return h.div
    .class("mt-1 flex flex-wrap gap-1 empty:hidden")
    .children(
      mod.on ? null : badge(h, "secondary", "Off"),
      mod.reach === null || !mod.on
        ? null
        : badge(h, mod.reach === "players" ? "warning" : "secondary", reach),
      mod.fit === "too_new"
        ? badge(h, "destructive", `Needs build ${mod.minGameVersion ?? "?"}`)
        : null,
      update === null ? null : badge(h, "info", `${update} in the mod list`),
    );
};

const ModRow = (
  h: H,
  unitId: Ids.UnitId,
  list: Mods.ModList,
  mod: Mods.InstalledMod,
  busy: boolean,
  write: Gate,
  inFiles: string,
) => {
  const name = mod.name ?? mod.file;
  const at =
    mod.sha256 === null || list.volumeId === null
      ? null
      : { volumeId: list.volumeId, path: `${list.folder}/${mod.file}`, sha256: mod.sha256 };
  const open = write.allowed && !busy ? {} : { disabled: true, note: write.reason ?? "" };
  return h.li
    .key(baseOf(mod.file))
    .class("flex min-h-15 items-center gap-3 px-4 py-2.5")
    .attr("data-mod", mod.file)
    .children(
      ModIcon(h, mod.icon && mod.source !== null ? iconOf(unitId, mod.source.repo) : null, !mod.on),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.div
            .class("flex flex-wrap items-baseline gap-x-2")
            .children(
              h.span
                .class("min-w-0 font-medium wrap-anywhere", !mod.on && "text-muted-foreground")
                .children(name),
              h.span
                .class("text-xs text-muted-foreground tabular-nums wrap-anywhere")
                .children(mod.version),
            ),
          Badges(h, mod),
          h.div
            .class("mt-0.5 flex min-w-0 flex-wrap gap-x-3 text-xs text-muted-foreground")
            .children(
              h.span.class("font-mono wrap-anywhere").children(mod.file),
              mod.source === null
                ? null
                : h.span
                    .class("wrap-anywhere @max-lg:hidden")
                    .children(`from github.com/${mod.source.repo}`),
            ),
        ),
      busy
        ? h.span
            .class("inline-grid size-8 place-items-center")
            .attrs({ role: "status", "aria-label": `Changing ${name}` })
            .children(Spinner(h, "text-muted-foreground"))
        : null,
      at === null
        ? Link(h, inFiles)
            .class("shrink-0 text-sm font-medium text-brand underline-offset-4 hover:underline")
            .children("Open in Files")
        : RowMenu(h, {
            key: `${baseOf(mod.file)}-menu`,
            label: `Actions for ${name}`,
            entries: [
              ...(mod.source === null
                ? []
                : [
                    {
                      value: "update",
                      label: "Install the latest release",
                      icon: "download" as const,
                      ...open,
                    },
                  ]),
              mod.on
                ? { value: "turnOff", label: "Turn off", icon: "pause", ...open }
                : { value: "turnOn", label: "Turn on", icon: "play", ...open },
              { value: "remove", label: "Remove…", icon: "trash", danger: true, ...open },
            ],
            onPick: (action) =>
              action === "update" || action === "turnOn" || action === "turnOff"
                ? Message.Asked({ change: { ...at, action }, name })
                : Message.AskedRemove({
                    row: {
                      file: mod.file,
                      change: { ...at, action: "remove" },
                      name,
                      sourced: mod.source !== null,
                      on: mod.on,
                    },
                  }),
          }),
    );
};

const ModsPanelNoDeps = Html.component({
  name: "ModsPanel",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Model,
  message: Message,
  queries: {
    list: { query: ListMods, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    access: { query: CheckAccess, args: ({ props }) => ({ checks: [writeOf(props.unitId)] }) },
  },
}).make({
  init: () => ({
    browsing: false,
    pending: [],
    removing: null,
    problem: null,
    notice: null,
    checked: null,
  }),
  update: {
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    Browsing: ($, { open }) => $.evolve({ browsing: open, problem: null }),
    Asked: ($, { change, name }) => {
      const key = keyOf(change);
      if ($.model.pending.includes(key)) return $.model;
      return $.evolve({ pending: (each) => [...each, key], problem: null, notice: null }).run(
        ChangeMods.make({ unitId: $.props.unitId, change, name }).pipe(
          Command.match({
            onSuccess: ({ notice }) => Message.Settled({ key, problem: null, notice }),
            onFailure: (error) => Message.Settled({ key, problem: problemOf(error), notice: null }),
          }),
        ),
      );
    },
    AskedRemove: ($, { row }) => $.evolve({ removing: row, problem: null }),
    Settled: ($, { key, problem, notice }) =>
      $.evolve({
        pending: (each) => each.filter((other) => other !== key),
        removing: (row) => (row?.file === key && problem === null ? null : row),
        problem,
        notice,
      }),
    ClickedCheck: ($) =>
      $.model.pending.includes(CHECK)
        ? $.model
        : $.evolve({ pending: (each) => [...each, CHECK], checked: null }).run(
            CheckModUpdates.make({ unitId: $.props.unitId }).pipe(
              Command.match({
                onSuccess: ({ mods }) =>
                  Message.Checked({
                    newer: mods.filter((mod) => (mod.source?.update ?? null) !== null).length,
                  }),
                onFailure: (error) =>
                  Message.Settled({ key: CHECK, problem: problemOf(error), notice: null }),
              }),
            ),
          ),
    Checked: ($, { newer }) =>
      $.evolve({ pending: (each) => each.filter((other) => other !== CHECK), checked: newer }),
  },
  view: (h, model) => {
    const { unitId } = h.props;
    const write = gateOf(h.queries.access, writeOf(unitId));
    return sectionColumn(h).children(
      UnitSectionRead(h, h.queries.list, {
        what: "mods",
        onRetry: Message.ClickedRetry(),
        children: (list) => {
          const inFiles = `${paths.server(unitId, "files")}${searchFor(list.directory, true)}`;
          const { removing, checked } = model;
          return [
            list.restartNeeded
              ? Callout(h, {
                  tone: "warning",
                  title: "The mods folder changed since the server started",
                  children: [
                    "Restart the server to load it. Players are disconnected while it restarts.",
                  ],
                })
              : null,
            list.mods.some(({ reach, on }) => on && reach === "players")
              ? Callout(h, {
                  tone: "note",
                  title: "Players need the content mods too",
                  children: [
                    "A player without the same content mods, at the same versions, cannot join. Share the list with your players.",
                  ],
                })
              : null,
            model.notice === null ? null : Callout(h, { tone: "note", children: [model.notice] }),
            removing !== null || model.browsing || model.problem === null
              ? null
              : ProblemBanner(h, { title: "That did not work", error: model.problem }),
            Group(h, {
              id: h.id("mods"),
              title: "Mods",
              icon: "package",
              count: list.mods.length === 0 ? undefined : `${list.mods.length}`,
              about: [
                `Game build ${list.build ?? "unknown"}. `,
                checked === null
                  ? null
                  : checked === 0
                    ? "No newer versions in the mod list. "
                    : `${checked} newer in the mod list. `,
                Link(h, inFiles)
                  .class("font-medium text-brand underline-offset-4 hover:underline")
                  .children("Add your own file"),
              ],
              actions: [
                GatedButton(h, {
                  key: "check",
                  props: {
                    label: "Check for updates",
                    labelClass: "@max-md/group:sr-only",
                    icon: "refresh",
                    gate: ALLOWED,
                    loading: model.pending.includes(CHECK),
                    disabled: !list.mods.some(({ source }) => source !== null),
                  },
                  onEmit: { Pressed: () => Message.ClickedCheck() },
                }),
                GatedButton(h, {
                  key: "browse",
                  props: {
                    label: "Browse",
                    rest: "mods",
                    icon: "search",
                    variant: "default",
                    opensDialog: true,
                    gate: ALLOWED,
                  },
                  onEmit: { Pressed: () => Message.Browsing({ open: true }) },
                }),
              ],
              children: [
                list.mods.length === 0
                  ? EmptyState(h, {
                      icon: "package",
                      title: "No mods yet",
                      description: `Browse the Mindustry mod list, or add your own .jar or .zip file to ${list.directory}.`,
                    })
                  : h.ul
                      .class("divide-y")
                      .attr("aria-label", "Installed mods")
                      .children(
                        list.mods.map((mod) =>
                          ModRow(
                            h,
                            unitId,
                            list,
                            mod,
                            model.pending.includes(mod.file),
                            write,
                            inFiles,
                          ),
                        ),
                      ),
                list.truncated
                  ? h.p
                      .class("border-t px-4 py-2.5 text-xs text-muted-foreground")
                      .children(
                        `Only the first files are shown. Open Files to see all of ${list.directory}.`,
                      )
                  : null,
              ],
            }),
            ModBrowser(h, {
              key: "browser",
              props: {
                open: model.browsing,
                unitId,
                installed: list.mods.flatMap(({ source }) =>
                  source === null ? [] : [source.repo.toLowerCase()],
                ),
                pending: model.pending,
                canInstall: write.allowed,
                problem: model.browsing ? model.problem : null,
              },
              onEmit: {
                Closed: () => Message.Browsing({ open: false }),
                Install: ({ repo, name }) =>
                  Message.Asked({ change: { action: "install", repo }, name }),
              },
            }),
            ConfirmDialog(h, {
              key: "remove",
              props: {
                open: removing !== null,
                title: `Remove ${removing?.name ?? ""}?`,
                target: `${list.directory}/${removing?.file ?? ""}`,
                lines: [
                  "Deletes the file from the server's volume.",
                  ...(removing?.sourced === false
                    ? ["Alloco cannot download this file again."]
                    : []),
                  ...(removing?.on === true && list.running
                    ? ["The server keeps running it until the next restart."]
                    : []),
                ],
                confirmLabel: "Remove",
                pending: removing !== null && model.pending.includes(removing.file),
                problem: removing === null ? null : model.problem,
              },
              onEmit: {
                Confirmed: () =>
                  removing === null
                    ? Message.AskedRemove({ row: null })
                    : Message.Asked({ change: removing.change, name: removing.name }),
                Closed: () => Message.AskedRemove({ row: null }),
              },
            }),
          ];
        },
      }),
    );
  },
});

export const ModsPanel = ModsPanelNoDeps.pipe(Component.provide(ModsLive));
