import { Backups, Bytes, Ids, type Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListVolumes } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { checking } from "../operations/accessChecks.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { ticks } from "../ui/clock.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { DataSize } from "../ui/DataSize.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu } from "../ui/Menu.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatExact } from "../ui/RelativeTime.ts";
import { nextSort, Sort } from "../ui/SortedTable.ts";
import { backUpChecks, type NamedCheck, namedGates } from "./backupAccess.ts";
import { BackUpVolume, DeleteBackup, ListProjectBackups } from "./backupsApi.ts";
import { BackupTable } from "./BackupTable.ts";
import { archiveHref, filterBackups, nounOf, storageTotal } from "./backupWording.ts";
import { RestoreBackupDialog } from "./RestoreBackupDialog.ts";

const VolumeBackupsMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  PickedFilter: { filter: Schema.String },
  ClickedSort: { by: Schema.String },
  ClickedBackUp: { volumeId: Schema.String },
  SucceededBackUp: {},
  FailedBackUp: { problem: Problem },
  PickedAction: { action: Schema.String, backup: Backups.Backup },
  ClosedDialog: {},
  ConfirmedDelete: {},
  SucceededDelete: { noun: Schema.String },
  FailedDelete: { problem: Problem },
  ClickedRetry: {},
});
type VolumeBackupsMessage = typeof VolumeBackupsMessage.Type;

const Props = Schema.Struct({
  organisationId: Ids.OrgId,
  projectId: Ids.ProjectId,
  unitId: Schema.NullOr(Ids.UnitId),
  /** The volume a restore goes into, for someone sent here to repair it. */
  into: Schema.NullOr(Ids.VolumeId),
});

const isVolumeId = Schema.is(Ids.VolumeId);

/** The browser streams the archive to disk, so its size does not have to fit in memory. */
const DownloadArchive = Command.make(
  "DownloadArchive",
  { args: { backupId: Ids.BackupId } },
  ({ backupId }) =>
    Effect.as(
      Effect.sync(() => window.location.assign(archiveHref(backupId))),
      Component.noop,
    ),
);

const mountedBy = (volumes: ReadonlyArray<Runtime.Volume>, unitId: Ids.UnitId | null) =>
  unitId === null
    ? volumes
    : volumes.filter(({ mounters }) => mounters.some((mounter) => mounter.unitId === unitId));

const WHOLE = "The volume no longer needs a restore.";

/** Someone sent here to repair a volume restores into that one or into none. */
const repairOf = (into: Ids.VolumeId | null, volumes: ReadonlyArray<Runtime.Volume> | null) => {
  if (into === null) return null;
  const volume = volumes?.find(({ id }) => id === into) ?? null;
  const ready = volume?.incomplete !== undefined;
  return { into, volume, ready, reason: volumes === null ? "The volume is still loading." : WHOLE };
};
type Repair = NonNullable<ReturnType<typeof repairOf>>;

type VolumesRead = AsyncResult.AsyncResult<
  { readonly volumes: ReadonlyArray<Runtime.Volume> },
  unknown
>;
type BackupsRead = AsyncResult.AsyncResult<
  { readonly backups: ReadonlyArray<Backups.Backup> },
  unknown
>;

/** One backup stands for the project's others: these rights are granted per project. */
const checksOf = (
  { projectId, unitId, into }: typeof Props.Type,
  reads: { readonly volumes: VolumesRead; readonly backups: BackupsRead },
): ReadonlyArray<NamedCheck> => {
  const scope = `project:${projectId}` as const;
  const backups = retainedQueryValue(reads.backups)?.backups ?? [];
  const [sample] = backups;
  const restorable = new Set([
    ...backups.map(({ volume }) => volume.id),
    ...(into === null ? [] : [into]),
  ]);
  return [
    ...(sample === undefined
      ? []
      : [
          {
            name: "delete",
            check: { action: "backup.delete", targets: { scope, resource: sample.id } } as const,
          },
          {
            name: "download",
            check: { action: "backup.download", targets: { scope, resource: sample.id } } as const,
          },
          { name: "secrets", check: { action: "secret.reveal", targets: { scope } } as const },
        ]),
    ...Array.from(restorable, (volume) => ({
      name: `restore:${volume}`,
      check: { action: "volume.restore", targets: { volume } } as const,
    })),
    ...mountedBy(retainedQueryValue(reads.volumes)?.volumes ?? [], unitId).flatMap(backUpChecks),
  ];
};

const VolumeBackupsModel = Schema.Struct({
  now: Schema.NullOr(Schema.DateTimeUtc),
  filter: Schema.String,
  sort: Sort,
  starting: Schema.Boolean,
  backup: Schema.NullOr(Backups.Backup),
  into: Schema.NullOr(Ids.VolumeId),
  open: Schema.Literals(["none", "restore", "delete"]),
  deleting: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type VolumeBackupsModel = typeof VolumeBackupsModel.Type;

type H = Html.H<VolumeBackupsMessage>;
type Choices = ReturnType<typeof filterBackups>["choices"];

interface Filtering {
  readonly choices: Choices;
  readonly filter: string;
  readonly filterName: string;
  readonly filtered: boolean;
}

const backupsOn = (
  backups: ReadonlyArray<Backups.Backup> | null,
  volumes: ReadonlyArray<Runtime.Volume> | null,
) =>
  volumes === null
    ? backups
    : (backups?.filter(({ volume }) => volumes.some(({ id }) => id === volume.id)) ?? null);

const ReadState = (h: H, read: BackupsRead) => {
  if (AsyncResult.isFailure(read))
    return h.div.class("p-4").children(
      ProblemBanner(h, {
        title: "Could not load the backups",
        error: read.cause,
        retry: { onPress: VolumeBackupsMessage.ClickedRetry(), pending: read.waiting },
      }),
    );
  return AsyncResult.isInitial(read)
    ? h.div
        .class("grid place-items-center py-12")
        .attrs({ role: "status", "aria-label": "Loading backups" })
        .children(Spinner(h, "text-muted-foreground"))
    : null;
};

const countOf = (shown: number, total: number) => (shown === total ? `${total}` : { shown, total });

const Dialogs = (
  h: H,
  { backup, into, open, deleting, problem }: VolumeBackupsModel,
  volumes: ReadonlyArray<Runtime.Volume> | null,
) => {
  if (backup === null) return [];
  const noun = nounOf(backup);
  return [
    RestoreBackupDialog(h, {
      key: "restore",
      props: {
        open: open === "restore",
        backup,
        volume: volumes?.find(({ id }) => id === into) ?? null,
      },
      onEmit: { Closed: () => VolumeBackupsMessage.ClosedDialog() },
    }),
    ConfirmDialog(h, {
      key: "delete",
      props: {
        open: open === "delete",
        title: `Delete this ${noun}?`,
        description: deletionOf(backup),
        confirmLabel: `Delete ${noun}`,
        pending: deleting,
        problem,
      },
      onEmit: {
        Confirmed: () => VolumeBackupsMessage.ConfirmedDelete(),
        Closed: () => VolumeBackupsMessage.ClosedDialog(),
      },
    }),
  ];
};

const ChooseBackup = (
  h: H,
  { volume, ready, reason }: Repair,
  { unitId, organisationId }: typeof Props.Type,
) => {
  const name = volume === null ? "" : ` ${volume.name}`;
  const over = !ready && reason === WHOLE;
  return Callout(h, {
    tone: "note",
    title: over
      ? `The volume${name} no longer needs a restore`
      : `Choose a backup for the volume${name}`,
    children: [
      over
        ? "It changed since you came here, so nothing can be restored from this page."
        : "A restore from here replaces the files of that volume only.",
    ],
    actions: [
      Link(
        h,
        unitId === null
          ? paths.feed(organisationId, "backups")
          : paths.server(unitId, "backups", organisationId),
      )
        .class(buttonLook({ size: "sm" }))
        .children(over ? "Show all backups" : "Cancel"),
    ],
  });
};

const FilterMenu = (h: H, { choices, filter, filterName, filtered }: Filtering) =>
  Menu(h, {
    key: "filter",
    props: {
      label: `Filter backups, ${filterName}`,
      attrs: { "data-compact-control": "toolbar" },
      look: buttonLook({
        variant: "outline",
        size: "toolbar",
        className: cn(
          "@max-md/group:w-8 @max-md/group:px-0",
          filtered &&
            "border-primary/30 bg-primary/10 text-primary dark:border-primary/30 dark:bg-primary/10",
        ),
      }),
      align: "end",
      entries: choices.map(({ value, label, count, ofVolume }, index) => ({
        value,
        label,
        detail: `${count}`,
        current: value === filter,
        separated: ofVolume && choices[index - 1]?.ofVolume === false,
        ...(ofVolume ? { icon: "storage" as const } : {}),
      })),
    },
    onEmit: {
      Picked: ({ value }) => VolumeBackupsMessage.PickedFilter({ filter: value }),
    },
    slots: {
      trigger: [
        Icon(h, "sliders", "size-3.5"),
        h.span
          .class("max-w-32 truncate @max-md/group:hidden")
          .children(filtered ? filterName : "All"),
        Icon(h, "chevronDown", "size-3.5 @max-md/group:hidden"),
      ],
      footer: null,
    },
  });

const ClearFilter = (h: H, filterName: string) =>
  h.div.class("border-b px-4 py-1 @md/group:hidden").children(
    PlainButton(h)
      .class(
        "touch-target relative inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-secondary px-2 text-xs focus-ring pointer-coarse:h-11",
      )
      .attrs({ "aria-label": "Clear backup filter" })
      .on("click", VolumeBackupsMessage.PickedFilter({ filter: "all" }))
      .children(h.span.class("truncate").children(filterName), Icon(h, "close", "size-3")),
  );

const NoBackups = (
  h: H,
  volumes: ReadonlyArray<Runtime.Volume> | null,
  { unitId, organisationId }: typeof Props.Type,
) =>
  volumes?.length === 0
    ? EmptyState(h, {
        icon: "archive",
        title: "No volumes to back up",
        description: "Mount a volume to start taking backups.",
        action:
          unitId === null
            ? []
            : [
                Link(h, paths.server(unitId, "volumes", organisationId))
                  .class(buttonLook({ size: "sm" }))
                  .children(Icon(h, "storage"), "Open Volumes"),
              ],
      })
    : EmptyState(h, {
        icon: "archive",
        title: "No backups yet",
        description:
          volumes === null
            ? "There are no backups here that you can see."
            : "Take a backup now or choose a schedule in Volumes.",
      });

const NoMatch = (h: H) =>
  h.div
    .class(
      "flex flex-wrap items-center justify-center gap-2 px-4 py-5 text-sm text-muted-foreground",
    )
    .children(
      h.span.attr("role", "status").children("No matching backups"),
      Button(h, {
        size: "sm",
        onPress: VolumeBackupsMessage.PickedFilter({ filter: "all" }),
        children: ["Show all"],
      }),
    );

export const VolumeBackupsPanel = Html.component({
  name: "VolumeBackupsPanel",
  props: Props,
  model: VolumeBackupsModel,
  message: VolumeBackupsMessage,
  queries: {
    backups: {
      query: ListProjectBackups,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    volumes: {
      query: ListVolumes,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    access: {
      query: CheckAccess,
      args: ({ props, queries }) => checking(checksOf(props, queries).map(({ check }) => check)),
    },
  },
}).make({
  init: () => ({
    now: null,
    filter: "all",
    sort: null,
    starting: false,
    backup: null,
    into: null,
    open: "none" as const,
    deleting: false,
    problem: null,
  }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    PickedFilter: ($, { filter }) => $.evolve({ filter }),
    ClickedSort: ($, { by }) => $.evolve({ sort: nextSort($.model.sort, by) }),
    ClickedBackUp: ($, { volumeId }) =>
      $.model.starting || !isVolumeId(volumeId)
        ? $.model
        : $.evolve({ starting: true }).run(
            BackUpVolume.make({ params: { volumeId }, query: {} }).pipe(
              Command.match({
                onSuccess: () => VolumeBackupsMessage.SucceededBackUp(),
                onFailure: (error) =>
                  VolumeBackupsMessage.FailedBackUp({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededBackUp: ($) =>
      $.evolve({ starting: false }).send(ToastProvider, notice("success", "Backup started")),
    FailedBackUp: ($, { problem }) =>
      $.evolve({ starting: false }).send(
        ToastProvider,
        failureNotice("Could not back up the volume", problem),
      ),
    PickedAction: ($, { action, backup }) => {
      if (action === "download") return $.run(DownloadArchive.make({ backupId: backup.id }));
      if (action === "delete") return $.evolve({ backup, open: "delete", problem: null });
      const volumes = retainedQueryValue($.queries.volumes)?.volumes ?? null;
      const repair = repairOf($.props.into, volumes);
      return repair?.ready === false
        ? $.model
        : $.evolve({
            backup,
            into: repair?.into ?? backup.volume.id,
            open: "restore",
            problem: null,
          });
    },
    ClosedDialog: ($) => $.evolve({ open: "none" }),
    ConfirmedDelete: ($) => {
      const { backup, deleting } = $.model;
      return backup === null || deleting
        ? $.model
        : $.evolve({ deleting: true, problem: null }).run(
            DeleteBackup.make({ params: { backupId: backup.id } }).pipe(
              Command.match({
                onSuccess: () => VolumeBackupsMessage.SucceededDelete({ noun: nounOf(backup) }),
                onFailure: (error) =>
                  VolumeBackupsMessage.FailedDelete({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededDelete: ($, { noun }) =>
      $.evolve({ open: "none", deleting: false }).send(
        ToastProvider,
        notice("success", `${noun.charAt(0).toUpperCase()}${noun.slice(1)} deleted`),
      ),
    FailedDelete: ($, { problem }) => $.evolve({ deleting: false, problem }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: () => [
    Subscription.make(
      "clock",
      Stream.map(ticks, (now) => VolumeBackupsMessage.Ticked({ now })),
    ),
  ],
  view: (h, model) => {
    const { unitId } = h.props;
    const { backups: read, volumes: volumesRead, access } = h.queries;
    const allVolumes = retainedQueryValue(volumesRead)?.volumes ?? null;
    const volumes = allVolumes === null ? null : mountedBy(allVolumes, unitId);
    const repair = repairOf(h.props.into, allVolumes);
    const gate = namedGates(checksOf(h.props, h.queries), access);
    const scoped = backupsOn(
      retainedQueryValue(read)?.backups ?? null,
      unitId === null || repair !== null ? null : volumes,
    );
    const { choices, rows } = filterBackups(scoped ?? [], model.filter);
    const picked = choices.find(({ value }) => value === model.filter);
    const filterName = picked?.label ?? "Deleted volume";
    const empty = scoped === null || scoped.length === 0;
    const filtered = !empty && model.filter !== "all";
    const total = storageTotal(rows);
    const { now } = model;
    const content = () => {
      if (scoped === null || now === null) return null;
      if (scoped.length === 0) return NoBackups(h, volumes, h.props);
      if (rows.length === 0) return NoMatch(h);
      return h.div.class("@container").children(
        BackupTable(h, {
          rows,
          now,
          sort: model.sort,
          rights: {
            restore: ({ volume }) =>
              repair?.ready === false
                ? { allowed: false, reason: repair.reason }
                : gate(`restore:${repair?.into ?? volume.id}`),
            download: gate("download"),
            secrets: gate("secrets"),
            remove: gate("delete"),
          },
          onSort: (by) => VolumeBackupsMessage.ClickedSort({ by }),
          onPick: (action, row) => VolumeBackupsMessage.PickedAction({ action, backup: row }),
        }),
      );
    };
    return h.div.class("flex min-w-0 flex-col gap-6").children(
      AsyncResult.isFailure(volumesRead)
        ? ProblemBanner(h, {
            title: "Could not load this server's volumes",
            error: volumesRead.cause,
            retry: { onPress: VolumeBackupsMessage.ClickedRetry(), pending: volumesRead.waiting },
          })
        : null,
      repair === null ? null : ChooseBackup(h, repair, h.props),
      Group(h, {
        id: h.id("backups"),
        icon: "archive",
        title:
          unitId !== null && (volumes === null || repair !== null) ? "Project backups" : "Backups",
        count: empty ? undefined : countOf(rows.length, scoped.length),
        ...(empty
          ? {}
          : {
              note: [
                total.bytes === null
                  ? null
                  : DataSize(h, { key: "stored", props: { bytes: total.bytes } }),
                total.rest,
              ],
            }),
        actions: [
          empty || choices.length < 2
            ? null
            : FilterMenu(h, { choices, filter: model.filter, filterName, filtered }),
          BackUpNow(h, volumes ?? [], model.starting, gate),
        ],
        children: [filtered ? ClearFilter(h, filterName) : null, ReadState(h, read), content()],
      }),
      ...Dialogs(h, model, allVolumes),
    );
  },
});

const deletionOf = (backup: Backups.Backup) =>
  `The ${nounOf(backup)} from ${formatExact(backup.createdAt)} (${backup.volume.name}${
    backup.sizeBytes === null ? "" : `, ${Bytes.format(backup.sizeBytes)}`
  }) will be permanently deleted from ${
    backup.destination.kind === "local" ? "this node" : `S3 bucket ${backup.destination.bucket}`
  }.`;

/** A backup locks one volume, so a server with several volumes asks which one to back up. */
const BackUpNow = (
  h: Html.H<VolumeBackupsMessage>,
  volumes: ReadonlyArray<Runtime.Volume>,
  starting: boolean,
  gate: ReturnType<typeof namedGates>,
) => {
  const [first] = volumes;
  if (first === undefined) return null;
  const allowed = volumes.filter(({ id }) => gate(`back-up:${id}`).allowed);
  if (volumes.length === 1 || allowed.length === 0) {
    const own = gate(`back-up:${first.id}`);
    return GatedButton(h, {
      key: "back-up",
      props: {
        label: "Back up now",
        icon: "archive",
        className: "@max-sm/group:[&_svg:not([data-slot=spinner])]:hidden",
        gate: own.allowed ? ALLOWED : deniedBecause(own.reason ?? "Permission denied."),
        loading: starting,
      },
      onEmit: { Pressed: () => VolumeBackupsMessage.ClickedBackUp({ volumeId: first.id }) },
    });
  }
  return Menu(h, {
    key: "back-up",
    props: {
      label: "Back up now",
      look: buttonLook({}),
      align: "end",
      entries: allowed.map(({ id, name }) => ({ value: id, label: name })),
      attrs: starting ? { "aria-busy": "true" } : {},
    },
    onEmit: { Picked: ({ value }) => VolumeBackupsMessage.ClickedBackUp({ volumeId: value }) },
    slots: {
      trigger: [
        starting ? Spinner(h) : Icon(h, "archive", "@max-sm/group:hidden"),
        "Back up now",
        Icon(h, "chevronDown"),
      ],
      footer: null,
    },
  });
};
