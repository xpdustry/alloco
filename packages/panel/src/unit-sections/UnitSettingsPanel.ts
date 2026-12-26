import { Bytes, Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { bothOf, type Gate, gateOf } from "../account/shared/accessGates.ts";
import { GetUnit, ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetOrganisationUsage, GetProject, ListShares } from "../api/sharedQueries.ts";
import { jsonText } from "../browser/jsonText.ts";
import { paths } from "../navigation/routes.ts";
import { RestartNotes } from "../server/RestartNotes.ts";
import { Badge } from "../ui/Badge.ts";
import { buttonLook } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { DataSize } from "../ui/DataSize.ts";
import { cores } from "../ui/format.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { sharedServers } from "./serverPicks.ts";
import { SourceSection } from "./SourceSection.ts";
import { type KnownServer, StartOrderNames } from "./StartOrderNames.ts";
import { LimitsDialog, ProcessDialog, saveUnit, StartOrderDialog } from "./unitEditDialogs.ts";
import { QuietValue } from "./unitFormFields.ts";
import { sectionColumn, UnitSectionRead } from "./UnitSectionRead.ts";
import { SaveUnit, UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";

const Editing = Schema.Literals(["limits", "process", "start-order"]);

const UnitSettingsMessage = UiSchema.TaggedEnum({
  ClickedEdit: { editing: Editing },
  ClosedEdit: {},
  ClickedRetry: {},
  ToggledMods: {},
});
type UnitSettingsMessage = typeof UnitSettingsMessage.Type;
type H = Html.H<UnitSettingsMessage>;

const checksOf = ({ id: unit, projectId: project }: Pick<Catalog.Unit, "id" | "projectId">) =>
  ({
    resize: { action: "unit.resize", targets: { unit } },
    update: { action: "unit.update", targets: { unit } },
    restart: { action: "power.restart", targets: { unit } },
    config: { action: "config.write", targets: { scope: `unit:${unit}` } },
    custom: { action: "unit.custom", targets: { project } },
    recipes: { action: "recipe.write", targets: {} },
  }) as const;

const usageCheck = (org: Ids.OrgId) =>
  ({ action: "config.read", targets: { scope: `org:${org}` } }) as const;

const unreadCause = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isFailure(result) && retainedQueryValue(result) === null ? result.cause : null;

const shownArg = (arg: string) => (arg === "" || /[\s"\\]/u.test(arg) ? jsonText(arg) : arg);

const Row = <const C extends View.Children<UnitSettingsMessage>>(
  h: H,
  label: string,
  children: C,
) => ValueRow(h, { key: label, label, children });

const EditButton = (h: H, label: string, editing: typeof Editing.Type, gate: Gate, ready = true) =>
  GatedButton(h, {
    key: editing,
    props: { label: "Edit", name: label, icon: "edit", gate, opensDialog: true, disabled: !ready },
    onEmit: { Pressed: () => UnitSettingsMessage.ClickedEdit({ editing }) },
  });

const LinkButton = (h: H, to: string, icon: IconName, label: string) =>
  Link(h, to).class(buttonLook()).attr("data-slot", "button").children(Icon(h, icon), label);

const PARTS = "flex min-w-0 flex-wrap items-center gap-x-2 text-sm";

const Readiness = (h: H, check: Catalog.UnitReadiness) => {
  switch (check.type) {
    case "running":
      return "Container running";
    case "docker":
      return "Docker health check";
    case "console":
      return h.span.class(PARTS).children(
        h.span("Console"),
        CopyValue(h, {
          key: "ready-line",
          props: { text: check.doneLine, what: "Console line", long: "unfold" },
        }),
      );
    case "tcp":
      return `TCP port ${check.port}`;
    case "http":
      return h.span.class(PARTS).children(
        h.span(`HTTP port ${check.port}`),
        CopyValue(h, {
          key: "ready-path",
          props: { text: check.path, what: "Readiness path", long: "unfold" },
        }),
        h.span
          .class("text-muted-foreground")
          .children(`Expect ${check.expectedStatus ?? "2xx or 3xx"}`),
      );
  }
};

const ProcessRows = (h: H, process: Catalog.UnitProcess) => {
  const copy = (text: string, what: string) =>
    CopyValue(h, { key: what, props: { text, what, long: "unfold" } });
  const args = (what: string, values: ReadonlyArray<string> | null) =>
    values === null
      ? QuietValue(h, "Image default")
      : values.length === 0
        ? QuietValue(h, "None")
        : CopyValue(h, {
            key: what,
            props: {
              text: values.join("\n"),
              shown: values.map(shownArg).join(" "),
              what,
              long: "unfold",
            },
          });
  return [
    Row(h, "Command", [args("Command", process.cmd)]),
    Row(h, "Entrypoint", [args("Entrypoint", process.entrypoint)]),
    Row(h, "Workdir", [
      process.workingDir === null
        ? QuietValue(h, "Image default")
        : copy(process.workingDir, "Working directory"),
    ]),
    Row(h, "User (UID:GID)", [
      CopyValue(h, {
        key: "user",
        props: { text: `${process.runsAs.uid}:${process.runsAs.gid}`, what: "User" },
      }),
    ]),
    Row(h, "Shared memory", [
      process.shmSizeBytes === null
        ? QuietValue(h, "Default")
        : DataSize(h, { key: "shared-memory", props: { bytes: process.shmSizeBytes } }),
    ]),
    Row(h, "Capabilities", [
      process.capAdd.length === 0
        ? QuietValue(h, "None added")
        : copy(process.capAdd.join(" "), "Capabilities"),
    ]),
    Row(h, "Console input", [process.console ? "Enabled" : QuietValue(h, "Disabled")]),
    Row(h, "Readiness", [Readiness(h, process.readiness)]),
    process.stopGraceSeconds === null
      ? null
      : Row(h, "Stop timeout", [`${process.stopGraceSeconds} s`]),
    process.tmpfs.length === 0
      ? null
      : WideRow(h, {
          key: "scratch",
          className: "gap-1",
          children: [
            h.span.class("text-sm font-medium").children("Scratch paths"),
            h.ul(
              process.tmpfs.map(({ path, sizeMiB }) =>
                h.li
                  .key(path)
                  .class(
                    "flex min-h-8 min-w-0 items-center justify-between gap-3 text-sm pointer-coarse:min-h-11",
                  )
                  .children(
                    CopyValue(h, {
                      key: `path:${path}`,
                      props: { text: path, what: "Scratch path", long: "unfold" },
                    }),
                    DataSize(h, { key: `size:${path}`, props: { bytes: sizeMiB * Bytes.MiB } }),
                  ),
              ),
            ),
          ],
        }),
  ];
};

const RuntimeGroup = (h: H, unit: Catalog.Unit) =>
  Group(h, {
    id: h.id("runtime"),
    title: "Runtime",
    icon: "pulse",
    children: [
      Row(h, "Desired state", [unit.wantedState === "running" ? "Running" : "Stopped"]),
      Row(h, "Last seen", [
        unit.runtime.observedAt === null
          ? "Never"
          : RelativeTime(h, { key: "seen", props: { at: unit.runtime.observedAt } }),
      ]),
      Row(h, "Created", [RelativeTime(h, { key: "created", props: { at: unit.createdAt } })]),
      Row(h, "Server ID", [
        CopyValue(h, {
          key: "server-id",
          props: { text: unit.id, what: "Server ID", long: "unfold" },
        }),
      ]),
      Row(h, "Run ID", [
        unit.runtime.runId === null
          ? QuietValue(h, "None")
          : CopyValue(h, {
              key: "run-id",
              props: { text: unit.runtime.runId, what: "Run ID", long: "unfold" },
            }),
      ]),
    ],
  });

/** A server without a recipe turns the mod manager on here; a recipe server's recipe decides. */
const ModsSettings = (h: H, unit: Catalog.Unit, gate: Gate) =>
  Group(h, {
    id: h.id("mods"),
    title: "Mods",
    icon: "package",
    actions:
      unit.recipeId !== null
        ? []
        : [
            GatedButton(h, {
              key: "mods",
              props: {
                label: unit.mods === null ? "Turn on" : "Turn off",
                name: "Mindustry mods",
                gate,
              },
              onEmit: { Pressed: () => UnitSettingsMessage.ToggledMods() },
            }),
          ],
    children: [
      Row(h, "Mindustry mods", [
        unit.mods === null
          ? QuietValue(h, "Off")
          : h.span.class("font-mono wrap-anywhere").children(unit.mods.directory),
      ]),
    ],
  });

/** Mindustry keeps mods in `config/mods` beside server.jar, which sits at a volume's root. */
const modsOf = (unit: Catalog.Unit): Catalog.UnitMods | null =>
  unit.mods !== null
    ? null
    : { game: "mindustry", directory: `${unit.config?.mounts[0]?.target ?? "/data"}/config/mods` };

const MountsGroup = (h: H, volumes: string | null, mounts: Catalog.UnitConfig["mounts"]) =>
  Group(h, {
    id: h.id("mounts"),
    title: "Mounts",
    icon: "storage",
    actions: volumes === null ? [] : [LinkButton(h, volumes, "storage", "Volumes")],
    children:
      mounts.length === 0
        ? [
            WideRow(h, {
              className: "text-sm text-muted-foreground",
              children: ["No volumes mounted"],
            }),
          ]
        : mounts.map((mount) =>
            ValueRow(h, {
              key: mount.volumeId,
              label: mount.volumeName,
              badge: mount.readOnly ? "Read-only" : undefined,
              children: [
                CopyValue(h, {
                  key: `target:${mount.volumeId}`,
                  props: { text: mount.target, what: "Mount path", long: "unfold" },
                }),
              ],
            }),
          ),
  });

const ResourcesGroup = (h: H, limits: Catalog.Unit["limits"], resize: Gate) =>
  Group(h, {
    id: h.id("resources"),
    title: "Resources",
    icon: "cpu",
    actions: [EditButton(h, "Edit resources", "limits", resize)],
    children: [
      Row(h, "CPU", [cores(limits.cpuMillis / 1000)]),
      Row(h, "Memory", [
        DataSize(h, {
          key: "memory",
          props: { bytes: limits.memoryMiB * Bytes.MiB },
        }),
      ]),
      Row(h, "Processes", [h.span.class("tabular-nums").children(`${limits.pidsLimit}`)]),
    ],
  });

const processAction = (
  h: H,
  { recipeId }: Catalog.Unit,
  { edit, readsRecipe }: { readonly edit: Gate; readonly readsRecipe: boolean },
) => {
  if (recipeId === null) return EditButton(h, "Edit process", "process", edit);
  return readsRecipe
    ? LinkButton(h, paths.recipe(recipeId), "edit", "Edit recipe")
    : Badge(h, { variant: "outline" }).children("Managed by recipe");
};

const ProcessGroup = (
  h: H,
  unit: Catalog.Unit,
  rights: { readonly edit: Gate; readonly readsRecipe: boolean },
) => {
  const process = unit.config?.process ?? null;
  return Group(h, {
    id: h.id("process"),
    title: "Process",
    icon: "terminal",
    actions: process === null ? [] : [processAction(h, unit, rights)],
    children:
      process === null
        ? [
            WideRow(h, {
              className: "text-sm text-muted-foreground",
              children: [
                unit.config === null
                  ? "You don’t have permission to view this server’s configuration."
                  : "No process configured",
              ],
            }),
          ]
        : ProcessRows(h, process),
  });
};

type Read<A> = AsyncResult.AsyncResult<A, unknown>;

interface ServerReads {
  readonly project: Read<unknown>;
  readonly projects: Read<{ readonly projects: ReadonlyArray<Catalog.Project> }>;
  readonly servers: ReadonlyArray<{
    readonly args: { readonly params: { readonly projectId: Ids.ProjectId } };
    readonly result: Read<{ readonly units: ReadonlyArray<Catalog.Unit> }>;
  }>;
}

const serversOf = ({ project, projects, servers }: ServerReads) => {
  const listed = retainedQueryValue(projects)?.projects;
  const known = (listed ?? []).flatMap((each) => {
    const read = servers.find(({ args }) => args.params.projectId === each.id);
    const units = read === undefined ? undefined : retainedQueryValue(read.result)?.units;
    return units === undefined ? [] : [{ project: each, units }];
  });
  return {
    known,
    complete: listed !== undefined && known.length === listed.length,
    failure:
      [project, projects, ...servers.map(({ result }) => result)]
        .map(unreadCause)
        .find(Predicate.isNotNull) ?? null,
  };
};

const namesOf = (
  known: ReturnType<typeof serversOf>["known"],
  incoming: Parameters<typeof sharedServers>[0],
) => ({
  known: new Map<string, KnownServer>(
    known.flatMap(({ project: { name }, units }) =>
      units.map((each) => [`${each.id}`, { unit: each, project: name }] as const),
    ),
  ),
  shared: new Map(incoming.map(({ scope, name }) => [scope.slice("unit:".length), name] as const)),
});

const StartOrderGroup = (
  h: H,
  unit: Catalog.Unit,
  {
    gate,
    failure,
    servers,
    before,
  }: {
    readonly gate: Gate;
    readonly failure: ReturnType<typeof unreadCause>;
    /** Null while some of the organisation's servers are still unknown. */
    readonly servers: Omit<Parameters<typeof StartOrderNames>[1], "label" | "ids"> | null;
    readonly before: ReadonlyArray<Ids.UnitId>;
  },
) =>
  Group(h, {
    id: h.id("start-order"),
    title: "Start order",
    icon: "order",
    actions: [EditButton(h, "Edit start order", "start-order", gate, servers !== null)],
    children: [
      failure === null
        ? null
        : h.div.class("p-4").children(
            ProblemBanner(h, {
              title: "Could not load the organisation’s servers",
              raised: false,
              error: failure,
              retry: {
                onPress: UnitSettingsMessage.ClickedRetry(),
                pending: false,
              },
            }),
          ),
      Row(h, "Wait for", [
        servers === null
          ? QuietValue(h, unit.startsAfter.length === 0 ? "None" : "Loading…")
          : StartOrderNames(h, {
              ...servers,
              label: "Wait for",
              ids: unit.startsAfter,
            }),
      ]),
      failure !== null
        ? null
        : Row(h, "Starts before", [
            servers === null
              ? QuietValue(h, "Loading…")
              : StartOrderNames(h, {
                  ...servers,
                  label: "Starts before",
                  ids: before,
                }),
          ]),
    ],
  });

const UnitSettingsPanelNoDeps = Html.component({
  name: "UnitSettingsPanel",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({ editing: Schema.NullOr(Editing) }),
  message: UnitSettingsMessage,
  queries: {
    unit: { query: GetUnit, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    rights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined
          ? undefined
          : {
              checks: Object.values(checksOf(unit)),
            };
      },
    },
    project: {
      query: GetProject,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined ? undefined : { params: { projectId: unit.projectId } };
      },
    },
    projects: {
      query: ListProjects,
      args: ({ queries }) => {
        const project = retainedQueryValue(queries.project)?.project;
        return project === undefined ? undefined : { params: { orgId: project.organisationId } };
      },
    },
    shares: {
      query: ListShares,
      args: ({ queries }) => {
        const project = retainedQueryValue(queries.project)?.project;
        return project === undefined ? undefined : { params: { orgId: project.organisationId } };
      },
    },
    usageRight: {
      query: CheckAccess,
      args: ({ queries }) => {
        const org = retainedQueryValue(queries.project)?.project.organisationId;
        return org === undefined ? undefined : { checks: [usageCheck(org)] };
      },
    },
    usage: {
      query: GetOrganisationUsage,
      args: ({ queries }) => {
        const org = retainedQueryValue(queries.project)?.project.organisationId;
        return org !== undefined && gateOf(queries.usageRight, usageCheck(org)).allowed
          ? { params: { orgId: org } }
          : undefined;
      },
    },
    servers: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        retainedQueryValue(queries.projects)?.projects.map(({ id }) => ({
          params: { projectId: id },
        })) ?? [],
    },
  },
}).make({
  init: () => ({ editing: null }),
  update: {
    ClickedEdit: ($, { editing }) => $.evolve({ editing }),
    ClosedEdit: ($) => $.evolve({ editing: null }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    ToggledMods: ($) => {
      const unit = retainedQueryValue($.queries.unit)?.unit;
      if (unit === undefined) return $.model;
      const settled = () => Component.noop;
      return $.run(
        saveUnit(unit, { mods: modsOf(unit) }, "save").pipe(
          Command.match({ onSuccess: settled, onFailure: settled }),
        ),
      );
    },
  },
  view: (h, model) =>
    sectionColumn(h).children(
      UnitSectionRead(h, h.queries.unit, {
        what: "this server",
        onRetry: UnitSettingsMessage.ClickedRetry(),
        children: ({ unit }) => {
          const checks = checksOf(unit);
          const gate = (check: keyof typeof checks) => gateOf(h.queries.rights, checks[check]);
          const org = retainedQueryValue(h.queries.project)?.project.organisationId;
          const { known, complete, failure } = serversOf(h.queries);
          const incoming = retainedQueryValue(h.queries.shares)?.incoming ?? [];
          const names = namesOf(known, incoming);
          const home = names.known.get(`${unit.id}`)?.project;
          const before = [...names.known.values()].flatMap(({ unit: each }) =>
            each.startsAfter.includes(unit.id) ? [each.id] : [],
          );
          const mayRestart = unit.wantedState === "running" && gate("restart").allowed;
          return [
            h.div.class("flex flex-col gap-3 empty:hidden").children(RestartNotes(h, unit)),
            (unit.config?.process ?? null) === null
              ? null
              : SourceSection(h, { key: "source", props: { unit, orgId: org ?? null } }),
            h.div.class("grid min-w-0 items-start gap-7 @min-[56rem]/page:grid-cols-2").children(
              h.div.class("flex min-w-0 flex-col gap-7").children(
                ResourcesGroup(h, unit.limits, gate("resize")),
                ProcessGroup(h, unit, {
                  edit: bothOf(gate("config"), gate("custom")),
                  readsRecipe: gate("recipes").allowed,
                }),
              ),
              h.div.class("flex min-w-0 flex-col gap-7").children(
                RuntimeGroup(h, unit),
                unit.config === null
                  ? null
                  : MountsGroup(
                      h,
                      org === undefined ? null : paths.server(unit.id, "volumes", org),
                      unit.config.mounts,
                    ),
                StartOrderGroup(h, unit, {
                  gate: gate("update"),
                  failure,
                  servers: org === undefined || !complete ? null : { ...names, org, home },
                  before,
                }),
                unit.recipeId === null && unit.config === null
                  ? null
                  : ModsSettings(h, unit, gate("config")),
              ),
            ),
            LimitsDialog(h, {
              key: "limits",
              props: {
                open: model.editing === "limits",
                subject: { unit, usage: retainedQueryValue(h.queries.usage)?.usage ?? null },
                mayRestart: false,
              },
              onEmit: { Closed: () => UnitSettingsMessage.ClosedEdit() },
            }),
            ProcessDialog(h, {
              key: "process",
              props: { open: model.editing === "process", subject: unit, mayRestart },
              onEmit: { Closed: () => UnitSettingsMessage.ClosedEdit() },
            }),
            StartOrderDialog(h, {
              key: "start-order",
              props: {
                open: model.editing === "start-order",
                subject: { unit, projects: known, shared: sharedServers(incoming) },
                mayRestart: false,
              },
              onEmit: { Closed: () => UnitSettingsMessage.ClosedEdit() },
            }),
          ];
        },
      }),
    ),
});

const UnitSettingsLive = Layer.mergeAll(
  UnitContextLive,
  SaveUnit.layerLasting,
  GetOrganisationUsage.layerLive,
).pipe(Layer.provide(UnitSectionsClient.layer));

export const UnitSettingsPanel = UnitSettingsPanelNoDeps.pipe(Component.provide(UnitSettingsLive));
