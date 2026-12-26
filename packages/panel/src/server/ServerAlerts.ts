import { Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Gate } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { ListUnitRuns } from "../api/unitRuns.ts";
import { paths } from "../navigation/routes.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { Dialog } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { Link } from "../ui/Link.ts";
import { Moment, RelativeTime } from "../ui/RelativeTime.ts";
import { stoppedWrite } from "../volumes/stoppedWrite.ts";
import { outOfMemory } from "./runs.ts";
import { isActive, viewOf } from "./unitView.ts";

const ServerAlertsMessage = UiSchema.TaggedEnum({
  ToggledSteps: { open: Schema.Boolean },
  ClickedStart: {},
  ClickedInstall: {},
  ClickedDelete: {},
});
type H = Html.H<typeof ServerAlertsMessage.Type>;

const ServerAlertsEvents = UiSchema.TaggedEnum({ Started: {}, Installed: {}, Deleted: {} });

const UNFINISHED = {
  needs_attention: { tone: "warning", title: "Setup needs attention" },
  failed: { tone: "danger", title: "Setup failed" },
  cancelled: { tone: "danger", title: "Setup cancelled" },
} as const;

const unfinishedOf = ({ setup }: Catalog.Unit) =>
  setup === null || setup.state === "running" || setup.state === "done"
    ? null
    : { ...setup, ...UNFINISHED[setup.state], stuck: setup.state === "needs_attention" };

const conjunction = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

const RestartNote = (h: H, note: Catalog.RestartNote) => {
  const shrinks = note.nextSizeMiB < note.sizeMiB;
  const size = (mebibytes: number) => Bytes.format(mebibytes * Bytes.MiB);
  const places = conjunction.format(note.paths);
  return Callout(h, {
    tone: "info",
    children: [
      "The new memory limit is live. ",
      InfoPopover(h, {
        key: "storage",
        props: {},
        view: (popover) =>
          h.span.class("contents").children(
            popover
              .trigger({
                element: PlainButton(h).class(
                  "touch-target cursor-help rounded-sm underline decoration-current/50 decoration-dotted underline-offset-4 focus-ring",
                ),
                openOnHover: true,
                delay: 250,
              })
              .attr("aria-description", places)
              .children("Temporary storage"),
            popover
              .portal(h.div)
              ?.children(
                popover
                  .positioner(h.div.class(INFO_POSITIONER))
                  .children(
                    popover
                      .popup(h.div.class(INFO_POPUP.note))
                      .children(h.span.class("font-mono text-xs").children(places)),
                  ),
              ),
          ),
      }),
      ` keeps its ${size(note.sizeMiB)} cap until the next restart, which ${shrinks ? "shrinks" : "grows"} it to ${size(note.nextSizeMiB)}.`,
    ],
  }).key(note.code);
};

const SavedLogs = (
  h: H,
  unit: Catalog.Unit,
  orgId: Ids.OrgId | null,
  runs: ReadonlyArray<Runtime.UnitRun>,
) => {
  // A stop can arrive before the run it ended has its exit.
  if (runs[0]?.exitedAt === null) return null;
  const saved = runs.find((run) => run.exitedAt !== null && run.hasLogs);
  if (saved === undefined || saved.exitedAt === null) return null;
  return Link(h, `${paths.server(unit.id, "console", orgId)}?run=${encodeURIComponent(saved.id)}`)
    .key("saved")
    .class(
      "flex min-h-12 items-center gap-2 rounded-xl border bg-card px-4 text-sm font-medium focus-ring-inset hover:bg-muted/50 active:bg-accent",
    )
    .children(
      h.span.class("mr-auto").children("Open saved logs"),
      h.span
        .class("text-xs font-normal text-muted-foreground tabular-nums")
        .children(Moment(h, { key: "ended", props: { at: saved.exitedAt } })),
      Icon(h, "outgoing", "size-4 text-muted-foreground"),
    );
};

type Gates = Readonly<Record<"start" | "update" | "remove", Gate>>;

interface Starting {
  readonly gates: Gates;
  readonly starting: boolean;
  readonly locked: boolean;
  readonly blocked: ReadonlyArray<Runtime.Volume>;
}

const SetupNotice = (
  h: H,
  setup: NonNullable<ReturnType<typeof unfinishedOf>>,
  isApp: boolean,
  { gates, starting, locked, blocked }: Starting,
) =>
  Callout(h, {
    tone: setup.tone,
    title: setup.title,
    children: [
      setup.error === null ? null : h.p(setup.error),
      h.p
        .class("text-xs text-muted-foreground")
        .children(RelativeTime(h, { key: "setup", props: { at: setup.at } })),
    ],
    actions: [
      Button(h, {
        size: "sm",
        opensDialog: true,
        onPress: ServerAlertsMessage.ToggledSteps({ open: true }),
        children: [setup.stuck ? "Resolve" : "View steps"],
      }),
      GatedButton(h, {
        key: "delete",
        props: { label: "Delete", icon: "trash", size: "sm", gate: gates.remove },
        onEmit: { Pressed: () => ServerAlertsMessage.ClickedDelete() },
      }),
      setup.stuck || blocked.length > 0
        ? null
        : GatedButton(h, {
            key: "retry",
            props: {
              label: isApp ? "Start" : "Install",
              icon: isApp ? "play" : "refresh",
              size: "sm",
              variant: "default",
              gate: isApp ? gates.start : gates.update,
              loading: starting,
              disabled: locked,
            },
            onEmit: {
              Pressed: () =>
                isApp ? ServerAlertsMessage.ClickedStart() : ServerAlertsMessage.ClickedInstall(),
            },
          }),
    ],
  }).key("setup");

const MemoryNotice = (h: H, unit: Catalog.Unit, orgId: Ids.OrgId | null, mayResize: boolean) =>
  Callout(h, {
    tone: "danger",
    title: "Ran out of memory",
    children: [
      `This server used all of its ${Bytes.format(unit.limits.memoryMiB * Bytes.MiB)} memory limit and was stopped. ${
        mayResize
          ? "Give it more memory in Settings."
          : "Ask someone who manages this server to give it more memory."
      }`,
    ],
    actions: [
      mayResize
        ? Link(h, paths.server(unit.id, "settings", orgId))
            .class(buttonLook({ size: "sm", variant: "default" }))
            .children(Icon(h, "memory"), "Change memory")
        : null,
    ],
  }).key("memory");

const HaltedNotice = (h: H, unit: Catalog.Unit, { gates, starting, locked }: Starting) =>
  Callout(h, {
    tone: "danger",
    title: unit.runtime.cause ?? "Halted after repeated crashes",
    children: ["This server crashed 3 times within 10 minutes, so alloco stopped restarting it."],
    actions: [
      gates.start.allowed
        ? Button(h, {
            size: "sm",
            variant: "default",
            loading: starting,
            disabled: locked,
            onPress: ServerAlertsMessage.ClickedStart(),
            children: [Icon(h, "play"), "Start"],
          })
        : null,
    ],
  }).key("halted");

const StoppedNotice = (h: H, { cause, observedAt }: Catalog.Unit["runtime"]) =>
  Callout(h, {
    tone: "warning",
    title: "Stopped unexpectedly",
    children: [
      cause === null ? null : h.p(cause),
      observedAt === null
        ? null
        : h.p
            .class("text-xs text-muted-foreground")
            .children(RelativeTime(h, { key: "stopped", props: { at: observedAt } })),
    ],
  }).key("stopped");

/** Why the node refuses to start this server. Its volume has the details and the way out. */
const BlockedNotice = Html.component({
  name: "BlockedNotice",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    orgId: Schema.NullOr(Ids.OrgId),
    volume: Runtime.Volume,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    operation: {
      query: GetOperation,
      args: ({ props }) => {
        const operationId = props.volume.incomplete?.operation ?? null;
        return operationId === null ? undefined : { params: { operationId } };
      },
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { unitId, orgId, volume } = h.props;
    const { incomplete } = volume;
    const write = incomplete === undefined ? null : stoppedWrite(incomplete, h.queries.operation);
    if (incomplete === undefined || write === null) return h.div.attr("hidden", "");
    return Callout(h, {
      tone: "warning",
      title: write.title,
      children: [
        `This server cannot start until the files of ${volume.name} are whole again.${
          incomplete.available
            ? ` The files from before the ${write.what} are safe in a backup.`
            : ""
        }`,
      ],
      actions: [
        Link(h, paths.server(unitId, "volumes", orgId))
          .class(buttonLook({ size: "sm", variant: "default" }))
          .children(Icon(h, "storage"), "Open Volumes"),
      ],
    });
  },
});

const SetupSteps = (h: H, operationId: Ids.OperationId, open: boolean) =>
  Dialog(h, {
    key: "steps",
    side: "right",
    open,
    title: "Setup",
    onClose: ServerAlertsMessage.ToggledSteps({ open: false }),
    body: () => [
      OperationDetail(h, {
        key: "setup",
        props: { operationId },
      }),
    ],
    footer: () => [
      Button(h, {
        onPress: ServerAlertsMessage.ToggledSteps({ open: false }),
        children: ["Close"],
      }),
    ],
  });

/** What went wrong with a server, or what it waits for, and what to do about it. */
export const ServerAlerts = Html.component({
  name: "ServerAlerts",
  props: Schema.Struct({
    unit: Catalog.Unit,
    orgId: Schema.NullOr(Ids.OrgId),
    starting: Schema.Boolean,
    locked: Schema.Boolean,
    blocked: Schema.Array(Runtime.Volume),
    gates: Schema.Struct({
      start: Gate,
      update: Gate,
      remove: Gate,
      resize: Gate,
      runs: Gate,
      console: Gate,
    }),
  }),
  model: Schema.Struct({ stepsOpen: Schema.Boolean }),
  message: ServerAlertsMessage,
  events: ServerAlertsEvents,
  queries: {
    runs: {
      query: ListUnitRuns,
      args: ({ props }) => (props.gates.runs.allowed ? { unitId: props.unit.id } : undefined),
    },
  },
})
  .make({
    init: () => ({ stepsOpen: false }),
    update: {
      ToggledSteps: ($, { open }) => $.set({ stepsOpen: open }),
      ClickedStart: ($) => $.emit(ServerAlertsEvents.Started()),
      ClickedInstall: ($) => $.emit(ServerAlertsEvents.Installed()),
      ClickedDelete: ($) => $.emit(ServerAlertsEvents.Deleted()),
    },
    view: (h, { stepsOpen }) => {
      const { unit, orgId, gates } = h.props;
      const { cause } = unit.runtime;
      const runs = gates.runs.allowed ? (retainedQueryValue(h.queries.runs)?.items ?? []) : [];
      const setup = unfinishedOf(unit);
      const stopped = unit.observedState === "stopped" && viewOf(unit).label === "Unexpected stop";
      return h.div.class("flex flex-col gap-3 empty:hidden").children(
        setup === null ? null : SetupNotice(h, setup, unit.recipeId === null, h.props),
        unit.setup !== null && setup?.stuck === true
          ? null
          : h.props.blocked.map((volume) =>
              BlockedNotice(h, {
                key: `blocked-${volume.id}`,
                props: { unitId: unit.id, orgId, volume },
              }),
            ),
        !outOfMemory(runs) ? null : MemoryNotice(h, unit, orgId, gates.resize.allowed),
        unit.observedState !== "halted" ? null : HaltedNotice(h, unit, h.props),
        !stopped ? null : StoppedNotice(h, unit.runtime),
        unit.observedState !== "waiting"
          ? null
          : Callout(h, {
              tone: "info",
              busy: true,
              title: cause ?? "Waiting for dependencies to start",
            }).key("waiting"),
        (unit.config?.restartNotes ?? []).map((note) => RestartNote(h, note)),
        !isActive(unit) && gates.console.allowed ? SavedLogs(h, unit, orgId, runs) : null,
        unit.setup === null ? null : SetupSteps(h, unit.setup.operationId, stepsOpen),
      );
    },
  })
  .pipe(Component.provide(ListUnitRuns.layerLive));
