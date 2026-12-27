import { Backups, Catalog, Ids, type Runtime } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html, HtmlMount } from "effect/ui/html";

import { GetUnit } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  decisionsOf,
  GetOrganisationUsage,
  GetVolumeUsage,
  ListVolumes,
} from "../api/sharedQueries.ts";
import { BackupContentsDialog } from "../backups/BackupContentsDialog.ts";
import { ListBackupPolicies } from "../backups/backupsApi.ts";
import { ExportArchiveDialog } from "../backups/ExportArchiveDialog.ts";
import { ImportArchiveDialog } from "../backups/ImportArchiveDialog.ts";
import { RestoreBackupDialog } from "../backups/RestoreBackupDialog.ts";
import { AskToLeave, OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { isRunning } from "../server/unitView.ts";
import { Button } from "../ui/Button.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Group } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import type { MenuEntry } from "../ui/Menu.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { mountableVolumes } from "../unit-sections/unitMounts.ts";
import { type Right, RightNote, rightsOf } from "../unit-sections/unitRights.ts";
import { sectionColumn, UnitSectionRead } from "../unit-sections/UnitSectionRead.ts";
import { SaveUnit, UnitContextLive, UnitSectionsClient } from "../unit-sections/unitSectionsApi.ts";
import {
  CreateVolumeDialog,
  MountChangeDialog,
  MountVolumeDialog,
  MoveMountDialog,
  ResizeVolumeDialog,
} from "../unit-sections/unitVolumeDialogs.ts";
import { UnitVolumesApiLive } from "../unit-sections/unitVolumesApi.ts";
import { DeleteVolumeDialog } from "./DeleteVolumeDialog.ts";
import { HalfRestored } from "./HalfRestored.ts";
import { KeepFilesDialog } from "./KeepFilesDialog.ts";
import { VolumeRow } from "./VolumeRow.ts";

const VolumeStep = Schema.Literals([
  "create",
  "mount",
  "move",
  "read-only",
  "unmount",
  "resize",
  "delete",
  "managed-files",
  "export",
  "import",
]);

const VolumesMessage = UiSchema.TaggedEnum({
  Resized: { compact: Schema.Boolean },
  UpdatedSearch: { search: Schema.String },
  ClickedStep: { step: VolumeStep },
  Picked: { volumeId: Ids.VolumeId, value: Schema.String },
  AskedRestore: { backup: Backups.Backup },
  AskedSteps: { operationId: Ids.OperationId },
  AskedKeep: { volumeId: Ids.VolumeId },
  ClosedAsked: {},
  ClosedDialog: {},
  ClosedCreate: {},
  ClosedMount: { toMake: Schema.Boolean },
  ClickedRetry: {},
});
type VolumesMessage = typeof VolumesMessage.Type;
type H = Html.H<VolumesMessage>;

const UPDATE = ["unit.update", "files.read"] as const;
const CREATE = ["volume.create"] as const;
const BUDGET = ["config.read"] as const;
const isStep = Schema.is(VolumeStep);

/** Narrower than this, a row folds its mounts and its policy away. */
const WIDE = 672;
const SEARCH_FROM = 5;

interface Row {
  readonly volume: Runtime.Volume;
  readonly mount: Runtime.VolumeMounter | null;
}

const matches = (needle: string, ...words: ReadonlyArray<string>) =>
  words.some((word) => word.toLowerCase().includes(needle));

/** Leads with the mount the search matched. */
const rowsOf = (
  volumes: ReadonlyArray<Runtime.Volume>,
  unit: Catalog.Unit | null,
  search: string,
): { readonly count: number; readonly rows: ReadonlyArray<Row> } => {
  const needle = search.trim().toLowerCase();
  if (unit !== null) {
    const rows = (unit.config?.mounts ?? []).flatMap((mount) => {
      const volume = volumes.find(({ id }) => id === mount.volumeId);
      return volume === undefined
        ? []
        : [
            {
              volume,
              mount: {
                unitId: unit.id,
                unitName: unit.name,
                target: mount.target,
                readOnly: mount.readOnly,
              },
            },
          ];
    });
    return {
      count: rows.length,
      rows: rows.filter(({ volume, mount }) => matches(needle, volume.name, mount.target)),
    };
  }
  const rows = volumes
    .toSorted((one, other) => one.name.localeCompare(other.name))
    .flatMap((volume): ReadonlyArray<Row> => {
      const found = volume.mounters.find(({ unitName, target }) =>
        matches(needle, unitName, target),
      );
      return matches(needle, volume.name) || found !== undefined
        ? [{ volume, mount: found ?? volume.mounters[0] ?? null }]
        : [];
    });
  return { count: volumes.length, rows };
};

const sharedNote = (unit: Catalog.Unit, listed: ReadonlyArray<Runtime.Volume>) => {
  const names = (unit.config?.mounts ?? [])
    .filter(({ volumeId }) => !listed.some(({ id }) => id === volumeId))
    .map(({ volumeName }) => volumeName);
  if (names.length === 0) return null;
  const [are, them] = names.length === 1 ? ["is", "it"] : ["are", "them"];
  return `${names.join(", ")} ${are} also used by another server, so managing ${them} takes the project.`;
};

const configured = ({ config }: Catalog.Unit, right: Right): Right => {
  if (config === null)
    return {
      allowed: false,
      missing: "You do not have permission to read this server's configuration.",
    };
  return config.process === null
    ? { allowed: false, missing: "Set up a process before you mount volumes on this server." }
    : right;
};

const noted = ({ allowed, missing }: Right) => ({
  disabled: !allowed,
  ...(missing === null ? {} : { note: missing }),
});

const NOT_MOUNTED: Right = {
  allowed: false,
  missing: "Unmount this volume from all servers first.",
};

const VolumesModel = Schema.Struct({
  compact: Schema.Boolean,
  search: Schema.String,
  step: Schema.NullOr(VolumeStep),
  volumeId: Schema.NullOr(Ids.VolumeId),
  asked: Schema.NullOr(Schema.Literals(["restore", "steps", "keep"])),
  backup: Schema.NullOr(Backups.Backup),
  operationId: Schema.NullOr(Ids.OperationId),
  keepId: Schema.NullOr(Ids.VolumeId),
});
type VolumesModel = typeof VolumesModel.Type;
type Budget = Runtime.OrganisationUsage | null;

const closed = { Closed: () => VolumesMessage.ClosedDialog() };

/** Where nothing is left to mount, the button leads to a new volume. */
const addRight = (mount: Right | null, create: Right, offers: boolean) =>
  mount?.allowed === true && !offers ? create : (mount ?? create);

const projectActions = (mounted: boolean, mayDelete: boolean): ReadonlyArray<MenuEntry> => [
  {
    value: "delete",
    label: "Delete…",
    icon: "trash",
    danger: true,
    separated: true,
    ...noted(mounted ? NOT_MOUNTED : { allowed: mayDelete, missing: null }),
  },
];

const mountActions = (readOnly: boolean, read: Right, change: Right): ReadonlyArray<MenuEntry> => [
  { value: "files", label: "Open in Files", icon: "folder", separated: true, ...noted(read) },
  { value: "move", label: "Change mount path…", icon: "edit", ...noted(change) },
  {
    value: "read-only",
    label: readOnly ? "Make writable…" : "Make read-only…",
    icon: "lock",
    ...noted(change),
  },
  {
    value: "unmount",
    label: "Unmount…",
    icon: "trash",
    danger: true,
    separated: true,
    ...noted(change),
  },
];

const VolumeDialogs = (
  h: H,
  volume: Runtime.Volume,
  step: VolumesModel["step"],
  reads: {
    readonly usage: Runtime.VolumeUsage | null;
    readonly budget: Budget;
    readonly inUnit: boolean;
  },
) => [
  ResizeVolumeDialog(h, {
    key: `resize-${volume.id}`,
    props: {
      open: step === "resize",
      subject: { volume, usage: reads.usage, budget: reads.budget },
      mayRestart: false,
    },
    onEmit: closed,
  }),
  BackupContentsDialog(h, {
    key: `managed-files-${volume.id}`,
    props: { open: step === "managed-files", volume },
    onEmit: closed,
  }),
  ExportArchiveDialog(h, {
    key: `export-${volume.id}`,
    props: { open: step === "export", volume },
    onEmit: closed,
  }),
  ImportArchiveDialog(h, {
    key: `import-${volume.id}`,
    props: { open: step === "import", volume },
    onEmit: closed,
  }),
  reads.inUnit
    ? null
    : DeleteVolumeDialog(h, {
        key: `delete-${volume.id}`,
        props: { open: step === "delete", volume },
        onEmit: closed,
      }),
];

/** These outlive the notice that opened them, which goes once the files are whole. */
const AskedDialogs = (
  h: H,
  { asked, backup, operationId, keepId }: VolumesModel,
  volumes: ReadonlyArray<Runtime.Volume>,
) => [
  backup === null
    ? null
    : RestoreBackupDialog(h, {
        key: "restore",
        props: {
          open: asked === "restore",
          backup,
          volume: volumes.find(({ id }) => id === backup.volume.id) ?? null,
        },
        onEmit: { Closed: () => VolumesMessage.ClosedAsked() },
      }),
  keepId === null
    ? null
    : KeepFilesDialog(h, {
        key: "keep",
        props: { open: asked === "keep", volume: volumes.find(({ id }) => id === keepId) ?? null },
        onEmit: { Closed: () => VolumesMessage.ClosedAsked() },
      }),
  operationId === null
    ? null
    : Dialog(h, {
        key: "steps",
        side: "right",
        open: asked === "steps",
        title: "What happened",
        onClose: VolumesMessage.ClosedAsked(),
        body: () => [OperationDetail(h, { key: operationId, props: { operationId } })],
        footer: () => [Button(h, { onPress: VolumesMessage.ClosedAsked(), children: ["Close"] })],
      }),
];

type RowProps = Parameters<typeof VolumeRow>[1]["props"];

const VolumeList = (h: H, inProject: boolean, rows: ReadonlyArray<RowProps>) =>
  h.div.children(
    ListHead(h, inProject),
    h.ul
      .class("@container/volumes divide-y divide-border/60")
      .attr("aria-label", "Volumes")
      .children(
        rows.map((props) => {
          const { id } = props.volume;
          return h.li.key(id).children(
            VolumeRow(h, {
              key: id,
              props,
              onEmit: {
                Picked: ({ value }) => VolumesMessage.Picked({ volumeId: id, value }),
                ClickedRetry: () => VolumesMessage.ClickedRetry(),
              },
            }),
            props.volume.incomplete === undefined
              ? null
              : h.div.class("px-4 pb-4 has-[>[hidden]]:hidden").children(
                  HalfRestored(h, {
                    key: "half",
                    props: { orgId: props.orgId, volume: props.volume },
                    onEmit: {
                      AskedRestore: ({ backup }) => VolumesMessage.AskedRestore({ backup }),
                      AskedSteps: ({ operationId }) => VolumesMessage.AskedSteps({ operationId }),
                      AskedKeep: () => VolumesMessage.AskedKeep({ volumeId: id }),
                    },
                  }),
                ),
          );
        }),
      ),
  );

const Search = (h: H, value: string, inProject: boolean) =>
  FilterField(h, {
    label: "Search volumes",
    placeholder: inProject ? "Name, server or path" : "Name or path",
    value,
    onUpdate: (search) => VolumesMessage.UpdatedSearch({ search }),
    className: "min-w-0 flex-1 @3xl/group:w-56 @3xl/group:flex-none",
  });

const AddVolume = (h: H, inProject: boolean, allowed: boolean) =>
  Button(h, {
    disabled: !allowed,
    onPress: VolumesMessage.ClickedStep({ step: inProject ? "create" : "mount" }),
    children: [Icon(h, "plus"), inProject ? "New volume" : "Mount volume"],
  });

interface Mounting {
  readonly unit: Catalog.Unit;
  readonly offered: ReadonlyArray<Runtime.Volume>;
  readonly mayCreate: boolean;
  readonly mayRestart: boolean;
  /** Whether the project has no volumes at all. */
  readonly isEmpty: boolean;
  readonly projectVolumes: string;
}

const MountDialogs = (h: H, { step, volumeId }: VolumesModel, mounting: Mounting) => {
  const { unit, offered, mayCreate, mayRestart } = mounting;
  const mount = unit.config?.mounts?.find((each) => each.volumeId === volumeId);
  return [
    MountVolumeDialog(h, {
      key: "mount",
      props: {
        open: step === "mount" && offered.length > 0,
        subject: { unit, available: offered, mayCreate },
        mayRestart,
      },
      onEmit: {
        Closed: ({ toMake = false }) => VolumesMessage.ClosedMount({ toMake }),
      },
    }),
    Dialog(h, {
      key: "nothing-to-mount",
      open: step === "mount" && offered.length === 0,
      title: "Mount volume",
      onClose: VolumesMessage.ClosedDialog(),
      body: () => [
        h.div
          .class("flex flex-col gap-3 text-sm text-muted-foreground")
          .children(
            h.p(
              mounting.isEmpty
                ? "This project has no volumes yet."
                : `All volumes in this project are already mounted on ${unit.name}.`,
            ),
            mayCreate
              ? null
              : Link(h, mounting.projectVolumes)
                  .class("self-start text-foreground underline")
                  .children("View project volumes"),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog),
        mayCreate
          ? Button(h, {
              variant: "default",
              onPress: VolumesMessage.ClickedStep({ step: "create" }),
              children: [Icon(h, "plus"), "New volume"],
            })
          : null,
      ],
    }),
    ...(mount === undefined
      ? []
      : [
          MoveMountDialog(h, {
            key: `move-${mount.volumeId}`,
            props: { open: step === "move", subject: { unit, mount }, mayRestart },
            onEmit: closed,
          }),
          MountChangeDialog(h, {
            key: `change-${mount.volumeId}`,
            props: {
              open: step === "read-only" || step === "unmount",
              subject: { unit, mount, change: step === "unmount" ? "unmount" : "read-only" },
              mayRestart,
            },
            onEmit: closed,
          }),
        ]),
  ];
};

const VolumesPanelNoDeps = Html.component({
  name: "VolumesPanel",
  props: Schema.Struct({
    orgId: Ids.OrgId,
    projectId: Ids.ProjectId,
    unitId: Schema.NullOr(Ids.UnitId),
  }),
  model: VolumesModel,
  message: VolumesMessage,
  queries: {
    unit: {
      query: GetUnit,
      args: ({ props: { unitId } }) => (unitId === null ? undefined : { params: { unitId } }),
    },
    volumes: {
      query: ListVolumes,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    policies: {
      query: ListBackupPolicies,
      args: ({ props }) => ({ params: { orgId: props.orgId } }),
    },
    unitRights: {
      query: CheckAccess,
      args: ({ props: { unitId } }) =>
        unitId === null
          ? undefined
          : { checks: UPDATE.map((action) => ({ action, targets: { unit: unitId } })) },
    },
    projectRights: {
      query: CheckAccess,
      args: ({ props }) => ({
        checks: CREATE.map((action) => ({ action, targets: { project: props.projectId } })),
      }),
    },
    updateRights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const volumes = retainedQueryValue(queries.volumes)?.volumes ?? [];
        return volumes.length === 0
          ? undefined
          : {
              checks: volumes.map(({ id }) => ({
                action: "volume.update" as const,
                targets: { volume: id },
              })),
            };
      },
    },
    scheduleRights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const volumes = retainedQueryValue(queries.volumes)?.volumes ?? [];
        return volumes.length === 0
          ? undefined
          : {
              checks: volumes.map(({ id }) => ({
                action: "volume.setBackupPolicy" as const,
                targets: { volume: id },
              })),
            };
      },
    },
    deleteRights: {
      query: CheckAccess,
      args: ({ props, queries }) => {
        const volumes = retainedQueryValue(queries.volumes)?.volumes ?? [];
        return volumes.length === 0 || props.unitId !== null
          ? undefined
          : {
              checks: volumes.map(({ id }) => ({
                action: "volume.delete" as const,
                targets: { volume: id },
              })),
            };
      },
    },
    budgetRight: {
      query: CheckAccess,
      args: ({ props: { orgId } }) => ({
        checks: BUDGET.map((action) => ({ action, targets: { scope: `org:${orgId}` as const } })),
      }),
    },
    budget: {
      query: GetOrganisationUsage,
      args: ({ props, model, queries }) =>
        (model.step === "resize" || model.step === "create") &&
        rightsOf(queries.budgetRight, BUDGET)("config.read").allowed
          ? { params: { orgId: props.orgId } }
          : undefined,
    },
    usage: {
      query: GetVolumeUsage,
      args: ({ model }) =>
        model.step === "resize" && model.volumeId !== null
          ? { params: { volumeId: model.volumeId } }
          : undefined,
    },
  },
}).make({
  init: () => ({
    compact: false,
    search: "",
    step: null,
    volumeId: null,
    asked: null,
    backup: null,
    operationId: null,
    keepId: null,
  }),
  update: {
    Resized: ($, { compact }) => $.evolve({ compact }),
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    ClickedStep: ($, { step }) => $.evolve({ step }),
    Picked: ($, { volumeId, value }) => {
      const { unitId, orgId } = $.props;
      const mount = retainedQueryValue($.queries.unit)?.unit.config?.mounts?.find(
        (each) => each.volumeId === volumeId,
      );
      if (value === "files" && unitId !== null && mount !== undefined)
        return $.run(
          OpenPath.make({
            to: `${paths.server(unitId, "files", orgId)}?path=${encodeURIComponent(mount.target)}`,
          }).pipe(Command.asNoop),
        );
      return isStep(value) ? $.evolve({ step: value, volumeId }) : $.model;
    },
    AskedRestore: ($, { backup }) => $.evolve({ asked: "restore", backup }),
    AskedSteps: ($, { operationId }) => $.evolve({ asked: "steps", operationId }),
    AskedKeep: ($, { volumeId }) => $.evolve({ asked: "keep", keepId: volumeId }),
    ClosedAsked: ($) => $.evolve({ asked: null }),
    ClosedDialog: ($) => $.evolve({ step: null }),
    ClosedCreate: ($) => $.evolve({ step: $.props.unitId === null ? null : "mount" }),
    ClosedMount: ($, { toMake }) => $.evolve({ step: toMake ? "create" : null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { orgId, projectId, unitId } = h.props;
    const { queries } = h;
    const unit = retainedQueryValue(queries.unit)?.unit ?? null;
    const volumes = retainedQueryValue(queries.volumes)?.volumes ?? [];
    const unitRight = rightsOf(queries.unitRights, UPDATE);
    const create = rightsOf(queries.projectRights, CREATE)("volume.create");
    const allowedAt = (read: typeof queries.updateRights, volumeId: Ids.VolumeId) => {
      const at = volumes.findIndex(({ id }) => id === volumeId);
      return decisionsOf(read)?.[at]?.status === "allow";
    };
    const loaded = retainedQueryValue(queries.volumes) !== null;
    const mounts = unit?.config?.mounts ?? [];
    const mayMount = unit === null ? null : configured(unit, unitRight("unit.update"));
    const offered = mountableVolumes(volumes, mounts).filter(
      ({ id }) => create.allowed || allowedAt(queries.updateRights, id),
    );
    const mayAdd = addRight(mayMount, create, offered.length > 0);
    const { count, rows } = rowsOf(volumes, unit, model.search);
    const ready = unitId === null || unit !== null;
    const read: AsyncResult.AsyncResult<unknown, unknown> = AsyncResult.isFailure(queries.unit)
      ? queries.unit
      : queries.volumes;
    const volume = volumes.find(({ id }) => id === model.volumeId);
    const change: Right = mayMount ?? { allowed: false, missing: null };
    const add = AddVolume(h, unitId === null, mayAdd.allowed && loaded);
    const budget = retainedQueryValue(queries.budget)?.usage ?? null;
    const listed = () => {
      if (!ready) return null;
      if (count === 0)
        return NoVolumes(h, { orgId, projectId, inUnit: unitId !== null, action: add });
      if (rows.length === 0)
        return NoMatch(h, {
          title: "No matching volumes",
          onClear: VolumesMessage.UpdatedSearch({ search: "" }),
        });
      return VolumeList(
        h,
        unitId === null,
        rows.map((row) => ({
          orgId,
          volume: row.volume,
          mount: row.mount,
          showServer: unitId === null,
          compact: model.compact,
          policies: retainedQueryValue(queries.policies)?.policies ?? null,
          policiesFailed: AsyncResult.isFailure(queries.policies),
          maySchedule: allowedAt(queries.scheduleRights, row.volume.id),
          extra:
            unitId === null
              ? projectActions(
                  row.volume.mounters.length > 0,
                  allowedAt(queries.deleteRights, row.volume.id),
                )
              : mountActions(
                  row.mount?.readOnly === true,
                  unitRight("files.read"),
                  change.allowed
                    ? { allowed: allowedAt(queries.updateRights, row.volume.id), missing: null }
                    : change,
                ),
        })),
      );
    };
    const note = unit !== null && loaded ? sharedNote(unit, volumes) : null;
    return sectionColumn(h).children(
      Group(h, {
        id: h.id("volumes"),
        title: "Volumes",
        focusable: true,
        icon: "storage",
        count: count === 0 ? undefined : { shown: rows.length, total: count },
        ...(note === null ? {} : { description: note }),
        toolbar:
          count >= SEARCH_FROM || model.search !== ""
            ? [Search(h, model.search, unitId === null)]
            : [],
        actions: count === 0 ? [] : [add],
        children: [
          h.div
            .key("list")
            .onMount(
              HtmlMount.Size().pipe(
                Mount.map(({ width }) =>
                  VolumesMessage.Resized({ compact: width > 0 && width < WIDE }),
                ),
              ),
            )
            .children(
              UnitSectionRead(h, read, {
                what: "the volumes",
                onRetry: VolumesMessage.ClickedRetry(),
                children: () => [listed()],
              }),
            ),
          mayMount?.allowed === false ? RightNote(h, mayMount) : null,
        ],
      }),
      CreateVolumeDialog(h, {
        key: "create",
        props: {
          open: model.step === "create",
          subject: {
            projectId,
            name: firstVolumeName(unit, volumes),
            budget,
          },
          mayRestart: false,
        },
        onEmit: { Closed: () => VolumesMessage.ClosedCreate() },
      }),
      ...AskedDialogs(h, model, volumes),
      ...(volume === undefined
        ? []
        : VolumeDialogs(h, volume, model.step, {
            usage: retainedQueryValue(queries.usage)?.usage ?? null,
            budget,
            inUnit: unitId !== null,
          })),
      ...(unit === null
        ? []
        : MountDialogs(h, model, {
            unit,
            offered,
            mayCreate: create.allowed,
            mayRestart: isRunning(unit) && change.allowed,
            isEmpty: volumes.length === 0,
            projectVolumes: paths.project(projectId, "volumes", orgId),
          })),
    );
  },
});

const NAME_LIMIT = 64;

const firstVolumeName = (unit: Catalog.Unit | null, volumes: ReadonlyArray<Runtime.Volume>) => {
  if (unit === null) return "";
  const taken = new Set(volumes.map(({ name }) => name));
  const endings = ["_data", ...volumes.map((_, index) => `_data${index + 2}`)];
  const names = endings.map(
    (ending) =>
      `${unit.name
        .trim()
        .slice(0, NAME_LIMIT - ending.length)
        .trimEnd()}${ending}`,
  );
  return names.find((name) => !taken.has(name)) ?? "";
};

const ListHead = (h: H, inProject: boolean) =>
  h.div
    .class(
      "hidden column-head grid-cols-volume items-center gap-x-3 border-b px-4 @2xl/group:grid @4xl/group:gap-x-5",
    )
    .children(
      h.span("Name"),
      h.span(inProject ? "Mounted on" : "Mount path"),
      h.span("Disk usage"),
      h.span("Backup policy"),
    );

const NoVolumes = (
  h: H,
  options: {
    readonly orgId: Ids.OrgId;
    readonly projectId: Ids.ProjectId;
    readonly inUnit: boolean;
    readonly action: ReturnType<typeof Button<VolumesMessage, ReadonlyArray<never>>>;
  },
) =>
  options.inUnit
    ? EmptyState(h, {
        icon: "storage",
        title: "No volumes mounted",
        description: [
          "Files outside a mounted volume are read-only, except ",
          h.code.class("font-mono").children("/tmp"),
          ".",
        ],
        action: [
          h.div.class("flex flex-wrap items-center justify-center gap-3").children(
            options.action,
            Link(h, paths.project(options.projectId, "volumes", options.orgId))
              .class("touch-target relative rounded-sm text-sm underline focus-ring")
              .children("View project volumes"),
          ),
        ],
      })
    : EmptyState(h, {
        icon: "storage",
        title: "No volumes yet",
        description: "Create a volume to keep files across deployments.",
        action: [options.action],
      });

export const VolumesPanel = VolumesPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      UnitContextLive,
      UnitVolumesApiLive,
      SaveUnit.layerLasting,
      AskToLeave.layer,
      OpenPath.layer,
    ).pipe(Layer.provide(UnitSectionsClient.layer)),
  ),
);
