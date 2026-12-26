import { type Access, Catalog, Ids, type Runtime, type Sources } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { bothOf, deniedBecause, type Gate, gateOf } from "../account/shared/accessGates.ts";
import { thenRefetched } from "../account/shared/settingsForm.ts";
import { GetUnit, ListRecipes } from "../api/queries.ts";
import { expecting, withReceipts } from "../api/Receipts.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { DeleteUnit, PowerUnit, RenameUnit, Verb } from "../api/serverCommands.ts";
import { CheckAccess, GetProject, ListVolumes } from "../api/sharedQueries.ts";
import { followChoice } from "../browser/localChoices.ts";
import { ConsolePanel, isPinned, pinKey } from "../console/ConsolePanel.ts";
import { folderAbove, linkOf, searchFor } from "../files/filesPlace.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths, RecipeOrigin, ServerTab } from "../navigation/routes.ts";
import { ask, Asked, ShellDialogs } from "../shell/ShellDialogs.ts";
import { accentOf } from "../ui/accent.ts";
import { PlainButton, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Pills } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Gone } from "../ui/Gone.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { NameDialog } from "../ui/NameDialog.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Page } from "../ui/Page.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { iconOf, UnitTile } from "../ui/recipeIcons.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { SectionNav } from "../ui/SectionNav.ts";
import { SelectField } from "../ui/SelectField.ts";
import { StateBadge, StatePill } from "../ui/UnitState.ts";
import { followUnsaved, SOURCE_FORM } from "../ui/UnsavedForms.ts";
import { type ShellKind, Viewport } from "../ui/Viewport.ts";
import { DeployNews } from "../unit-sections/DeployNews.ts";
import { DeployUnit, GetUnitSource } from "../unit-sections/unitSourceApi.ts";
import { deployActionOf } from "../unit-sections/unitSourceView.ts";
import { deleteWords } from "./consequences.ts";
import { consoleOf } from "./consoleLink.ts";
import { FreedBudget } from "./FreedBudget.ts";
import { LeaveServer } from "./LeaveServer.ts";
import { Maintenance } from "./Maintenance.ts";
import { Range, RANGES } from "./metrics.ts";
import { Overview } from "./Overview.ts";
import { POWER } from "./power.ts";
import { type ImageAction, PowerSheet } from "./PowerSheet.ts";
import { RecipeRunDialog } from "./RecipeRunDialog.ts";
import { restartLabel, RestartNotice, restartReasons, restartWords } from "./restart.ts";
import { RecipeVerb } from "./runRecipe.ts";
import { ServerSection } from "./ServerSection.ts";
import { ServerSubtitle } from "./ServerSubtitle.ts";
import { isRunning, verbsOf } from "./unitView.ts";

export { preloadServerSection } from "./ServerSection.ts";

const Asking = Schema.Literals([
  "rename",
  "delete",
  "restart",
  "power",
  "install",
  "update",
  "reinstall",
  "log",
]);

const isRange = Schema.is(Range);
const Edit = Schema.Literals(["rename", "delete"]);
type Edit = typeof Edit.Type;

const EDIT_FAILURES: Readonly<Record<Edit, string>> = {
  rename: "Could not rename the server",
  delete: "Could not delete the server",
};

const Shown = Schema.Struct({
  id: Ids.UnitId,
  projectId: Ids.ProjectId,
  name: Schema.String,
  revision: Catalog.Unit.fields.revision,
});
type Shown = typeof Shown.Type;

export const ServerMessage = UiSchema.TaggedEnum({
  ClickedPower: { verb: Verb, unit: Shown },
  AskedFor: { asking: Asking },
  ClickedSaveAsRecipe: {},
  ClickedSwitch: {},
  ClosedDialog: {},
  SubmittedName: { name: Schema.String, unit: Shown },
  ConfirmedDelete: { unit: Shown },
  ClickedDeploy: { undo: Schema.Boolean, unit: Shown },
  SettledDeploy: {},
  FailedDeploy: { name: Schema.String, problem: Problem },
  ClickedLog: { buildId: Ids.BuildId },
  SawUnsaved: { edited: Schema.Boolean },
  SettledPower: {},
  FailedPower: { verb: Verb, problem: Problem },
  SucceededRename: {},
  SucceededDelete: { name: Schema.String },
  FailedEdit: { edit: Edit, problem: Problem },
  PickedRange: { value: Schema.String },
  ReadPin: { value: Schema.NullOr(Schema.String) },
  ClickedRetry: {},
});

interface PlaceReads {
  readonly unit: AsyncResult.AsyncResult<{ readonly unit: Catalog.Unit }, unknown>;
  readonly project: AsyncResult.AsyncResult<{ readonly project: Catalog.Project }, unknown>;
}

const upOf = ({ unit: read, project: owner }: PlaceReads) => {
  const unit = unitOf(read);
  const project = retainedQueryValue(owner)?.project ?? null;
  return unit === null
    ? { to: paths.fleet, label: "Fleet" }
    : {
        to: paths.project(unit.projectId, "servers", project?.organisationId ?? null),
        label: project?.name ?? "project",
      };
};

const unitOf = (result: AsyncResult.AsyncResult<{ readonly unit: Catalog.Unit }, unknown>) =>
  retainedQueryValue(result)?.unit ?? null;

/** A volume that the project's list leaves out is mounted, but out of the viewer's reach. */
const readsMounts = (unit: Catalog.Unit, listed: ReadonlyArray<{ readonly id: string }> | null) =>
  listed !== null &&
  (unit.config?.mounts ?? []).every(({ volumeId }) => listed.some(({ id }) => id === volumeId));

const TAB_LABELS: Readonly<Record<ServerTab, string>> = {
  overview: "Overview",
  console: "Console",
  files: "Files",
  backups: "Backups",
  variables: "Variables",
  volumes: "Volumes",
  settings: "Settings",
  network: "Network",
  access: "Access",
  history: "Activity",
};

const checkOf = (unitId: Ids.UnitId) =>
  ({
    console: { action: "console.read", targets: { unit: unitId } },
    files: { action: "files.read", targets: { unit: unitId } },
    network: { action: "network.read", targets: { scope: `unit:${unitId}` } },
    members: { action: "member.list", targets: { scope: `unit:${unitId}` } },
    rename: { action: "unit.update", targets: { unit: unitId } },
    resize: { action: "unit.resize", targets: { unit: unitId } },
    remove: { action: "unit.delete", targets: { unit: unitId } },
    runs: { action: "power.read", targets: { unit: unitId } },
    start: { action: "power.start", targets: { unit: unitId } },
    stop: { action: "power.stop", targets: { unit: unitId } },
    restart: { action: "power.restart", targets: { unit: unitId } },
    update: { action: "power.update", targets: { unit: unitId } },
    recipe: { action: "recipe.write", targets: {} },
  }) as const satisfies Record<string, Access.Check>;

type Checked = keyof ReturnType<typeof checkOf>;

const NEEDS: Readonly<Partial<Record<ServerTab, Checked>>> = {
  console: "console",
  files: "files",
  // A volume is reached through every server that mounts it, so the node lists what a person reaches.
  backups: "files",
  network: "network",
  access: "members",
};

const CONFIGURED: ReadonlySet<ServerTab> = new Set(["files", "variables", "volumes", "settings"]);

const NO_CONFIG = "You do not have permission to view this server's configuration.";

const RANGE_CHOICES = Object.values(RANGES).map(({ value, label }) => ({ value, label }));

const RENAME = { value: "rename", label: "Rename", icon: "edit" } as const;
const SAVE = { value: "save", label: "Save as recipe", icon: "book" } as const;

const ServerModel = Schema.Struct({
  asking: Schema.NullOr(Asking),
  power: Schema.NullOr(Verb),
  edit: Schema.NullOr(Schema.Literals([...Edit.literals, "deleted"])),
  deploying: Schema.Boolean,
  log: Schema.NullOr(Ids.BuildId),
  /** Whether the source has edits that a deploy would leave out. */
  edited: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  range: Range,
  /** What this browser keeps about the console on the overview. */
  pin: Schema.NullOr(Schema.String),
});
type ServerModel = typeof ServerModel.Type;
type H = Html.H<typeof ServerMessage.Type>;
type UnitRead = PlaceReads["unit"];
type Reasons = ReturnType<typeof restartReasons>;

/** What every part of the page asks about the server it shows. */
interface Place {
  readonly unit: Catalog.Unit;
  readonly shown: Shown;
  readonly orgId: Ids.OrgId | null;
  readonly phone: boolean;
  readonly model: ServerModel;
  readonly reasons: Reasons;
  readonly gate: (check: Checked) => Gate;
  /** Whether a restore left a volume of this server unfinished, so a start is refused. */
  readonly awaitsFiles: boolean;
  readonly source: Sources.UnitSourceView | null;
}

const reviewing = (phone: boolean) =>
  ServerMessage.AskedFor({ asking: phone ? "power" : "restart" });

const retryOf = ({ waiting }: UnitRead) => ({
  onPress: ServerMessage.ClickedRetry(),
  pending: waiting,
});

const Waiting = (h: H) =>
  h.div.class("grid flex-1 place-items-center py-24").children(Spinner(h, "text-muted-foreground"));

const Unread = (h: H, read: UnitRead) => {
  if (!AsyncResult.isFailure(read)) return Waiting(h);
  return ProblemBanner(h, {
    title: "Could not load this server",
    error: read.cause,
    retry: retryOf(read),
  });
};

const Outdated = (h: H, read: UnitRead, flush: boolean) =>
  AsyncResult.isFailure(read)
    ? h.div
        .key("outdated")
        .class(flush && "phone:p-3")
        .children(
          ProblemBanner(h, {
            title: "Could not refresh this server",
            raised: false,
            error: read.cause,
            retry: retryOf(read),
          }),
        )
    : null;

const LastSeen = (h: H, { observedAt }: Catalog.Unit["runtime"]) =>
  observedAt === null
    ? null
    : h.span
        .class(
          "flex items-center gap-1 font-sans text-xs font-normal tracking-normal text-muted-foreground",
        )
        .children(
          Icon(h, "clock", "size-3.5"),
          "Last seen ",
          RelativeTime(h, { key: "seen", props: { at: observedAt } }),
        );

const SwitchHeading = (h: H, { name }: Catalog.Unit) =>
  PlainButton(h)
    .class(
      "touch-target flex max-w-full min-w-0 items-center gap-1 rounded-md focus-ring-inset active:bg-accent/50",
    )
    .attrs({
      "aria-haspopup": "dialog",
      "aria-label": `Switch server, ${name}`,
    })
    .on("click", ServerMessage.ClickedSwitch())
    .children(
      h.span.class("truncate").children(name),
      Icon(h, "chevronDown", "size-4 shrink-0 text-foreground/85"),
    );

const PhonePower = (h: H, { unit, reasons, model }: Place) =>
  PlainButton(h)
    .key("power")
    .class(cn(ROUND, reasons !== null && "border-warning-border text-warning-foreground"))
    .attrs({
      "aria-haspopup": "dialog",
      "aria-label": `Power actions, ${unit.name}${reasons === null ? "" : `, ${restartLabel(reasons)}`}`,
    })
    .on("click", ServerMessage.AskedFor({ asking: "power" }))
    .children(model.power !== null ? Spinner(h, "size-4.5") : Icon(h, "power"));

/** The mounted volumes whose files a restore has not finished. */
const blockedOf = ({ config }: Catalog.Unit, volumes: ReadonlyArray<Runtime.Volume> | null) => {
  const mounted = new Set(config?.mounts?.map(({ volumeId }) => volumeId));
  return (volumes ?? []).filter(
    ({ id, incomplete }) => incomplete !== undefined && mounted.has(id),
  );
};

const gateOn = (check: Checked, own: Gate, waitsFor: Runtime.Volume | undefined) =>
  check === "start" && waitsFor !== undefined
    ? bothOf(own, deniedBecause(`This server waits for the files of the volume ${waitsFor.name}.`))
    : own;

const PowerButtons = (h: H, { unit, shown, phone, model, reasons, gate, awaitsFiles }: Place) =>
  verbsOf(unit).map((verb) => {
    const reviews = verb === "restart" && reasons !== null;
    return GatedButton(h, {
      key: verb,
      props: {
        label: POWER[verb].label,
        icon: POWER[verb].icon,
        size: "toolbar",
        variant: verb === "start" && !awaitsFiles ? "default" : "outline",
        gate: gate(verb === "skip-wait" ? "start" : verb),
        loading: model.power === verb,
        disabled: model.power !== null,
        opensDialog: reviews,
      },
      onEmit: {
        Pressed: () =>
          reviews ? reviewing(phone) : ServerMessage.ClickedPower({ verb, unit: shown }),
      },
    });
  });

const DeployLogSheet = Component.lazy("DeployLogSheet", () =>
  import("../unit-sections/DeployLogSheet.ts").then((module) => module.DeployLogSheet),
);

const UNSAVED = deniedBecause("Deploy or discard the changes to the source first.");

const imageActionOf = ({ unit, shown, model, gate, source }: Place) => {
  const deploy = source?.deploy ?? null;
  const { recipeId, config } = unit;
  if (recipeId !== null && (config?.process ?? null) !== null) {
    const action: ImageAction = {
      label: "Update",
      icon: "refresh",
      gate: gate("update"),
      runs: false,
      loading: false,
      opensDialog: true,
    };
    return { action, message: ServerMessage.AskedFor({ asking: "update" }) };
  }
  const offered = deployActionOf(unit, deploy);
  if (offered === null) return null;
  const buildId = offered.runs ? (deploy?.buildId ?? null) : null;
  const action: ImageAction = {
    ...offered,
    gate: !offered.runs && model.edited ? bothOf(gate("update"), UNSAVED) : gate("update"),
    loading: model.deploying || (offered.runs && buildId === null),
    opensDialog: buildId !== null,
  };
  return {
    action,
    message:
      buildId === null
        ? ServerMessage.ClickedDeploy({ undo: false, unit: shown })
        : ServerMessage.ClickedLog({ buildId }),
  };
};

const ImageButton = (h: H, place: Place) => {
  const image = imageActionOf(place);
  if (image === null) return null;
  const { runs, ...props } = image.action;
  return GatedButton(h, {
    key: "image",
    props: {
      ...props,
      size: "toolbar",
      ...(runs ? { iconClass: "motion-safe:animate-pulse" } : {}),
    },
    onEmit: { Pressed: () => image.message },
  });
};

const RangePicker = (h: H, range: Range) =>
  h.div
    .key("range")
    .class("shrink-0")
    .children(
      h.div.class("hidden @5xl:flex").children(
        Pills(h, {
          key: "pills",
          label: "Time range",
          value: range,
          items: RANGE_CHOICES,
          onPick: (value) => ServerMessage.PickedRange({ value }),
        }),
      ),
      h.div.class("@5xl:hidden").children(
        SelectField(h, {
          key: "select",
          props: {
            label: "Time range",
            options: RANGE_CHOICES,
            value: range,
            look: "small",
            align: "end",
          },
          onEmit: { Picked: ({ value }) => ServerMessage.PickedRange({ value }) },
        }),
      ),
    );

const restartNote = ({ allowed, reason }: Gate) =>
  allowed ? "Restarting interrupts active connections." : (reason ?? "Permission denied.");

const Dialogs = (h: H, place: Place) => {
  const { unit, shown, orgId, model, reasons, gate, source } = place;
  const image = imageActionOf(place);
  const locked = model.power !== null;
  const words = reasons === null ? null : restartWords(reasons);
  const mayRestart = gate("restart");
  const canRestart = reasons !== null && verbsOf(unit).includes("restart");
  const closed = { Closed: () => ServerMessage.ClosedDialog() };
  const problemIn = (edit: Edit) => (model.asking === edit ? model.problem : null);
  return [
    NameDialog(h, {
      key: "rename",
      props: {
        open: model.asking === "rename",
        title: "Rename server",
        current: unit.name,
        submitLabel: "Rename",
        pending: model.edit !== null,
        problem: problemIn("rename"),
      },
      onEmit: {
        Submitted: ({ name }) => ServerMessage.SubmittedName({ name, unit: shown }),
        Closed: () => ServerMessage.ClosedDialog(),
      },
    }),
    PowerSheet(h, {
      key: "power-sheet",
      props: {
        open: model.asking === "power",
        unit,
        busy: model.power,
        gates: {
          start: gate("start"),
          stop: gate("stop"),
          restart: mayRestart,
        },
        image: image?.action ?? null,
      },
      onEmit: {
        Chosen: ({ verb }) => ServerMessage.ClickedPower({ verb, unit: shown }),
        AskedImage: () => image?.message,
        Closed: () => ServerMessage.ClosedDialog(),
      },
    }),
    ConfirmDialog(h, {
      key: "restart",
      props: {
        open: model.asking === "restart",
        title: `Restart ${unit.name}?`,
        description: words?.description ?? "No changes are waiting for a restart.",
        lines: words?.lines ?? [],
        linesLabel: words?.label ?? "",
        notes: [...(words?.notes ?? []), ...(canRestart ? [restartNote(mayRestart)] : [])],
        confirmLabel: "Restart server",
        confirmDisabled: !canRestart || !mayRestart.allowed || locked,
        pending: model.power === "restart",
        problem: null,
      },
      onEmit: {
        ...closed,
        Confirmed: () => ServerMessage.ClickedPower({ verb: "restart", unit: shown }),
      },
    }),
    ConfirmDialog(h, {
      key: "delete",
      props: {
        open: model.asking === "delete",
        title: `Delete ${unit.name}?`,
        lines: deleteWords(unit),
        warning: "This cannot be undone.",
        confirmLabel: `Delete ${unit.name}`,
        typeToConfirm: unit.name,
        pending: model.edit !== null,
        problem: problemIn("delete"),
      },
      onEmit: { ...closed, Confirmed: () => ServerMessage.ConfirmedDelete({ unit: shown }) },
      slots: {
        effects:
          orgId === null
            ? null
            : FreedBudget(h, { key: "freed", props: { orgId, unitId: unit.id } }),
      },
    }),
    ...RecipeVerb.literals.map((verb) =>
      RecipeRunDialog(h, {
        key: `run:${verb}`,
        props: { open: model.asking === verb, unit, verb },
        onEmit: closed,
      }),
    ),
    model.log === null || orgId === null
      ? null
      : DeployLogSheet(h, {
          key: "log",
          props: {
            projectId: unit.projectId,
            orgId,
            buildId: model.log,
            open: model.asking === "log",
            deployOf: unit.id,
          },
          fallback: () => h.div.attr("hidden", ""),
          onEmit: { ...closed, Rebuilt: () => undefined },
        }),
    source === null
      ? null
      : DeployNews(h, { key: "deploy-news", props: { name: unit.name, view: source } }),
  ];
};

const isGone = (read: UnitRead) =>
  AsyncResult.isFailure(read) && problemOf(read.cause).status === 404;

const refusalOf = (unit: Catalog.Unit, gate: (check: Checked) => Gate) => (tab: ServerTab) => {
  const need = NEEDS[tab];
  if (need !== undefined && gate(need).state === "denied") return gate(need).reason;
  return CONFIGURED.has(tab) && unit.config === null ? NO_CONFIG : null;
};

/** Backups used to live under Volumes, so a link there still finds them. */
const reachedTab = (asked: ServerTab, refused: (tab: ServerTab) => string | null) =>
  asked === "volumes" && refused("volumes") !== null && refused("backups") === null
    ? "backups"
    : asked;

const aboveFolder = (unit: Catalog.Unit, search: string, orgId: Ids.OrgId | null) => {
  const mounts = unit.config?.mounts ?? [];
  const above = folderAbove(mounts, search);
  if (above === null) return null;
  const query = above === mounts[0]?.target ? "" : searchFor(above, true);
  return { to: `${paths.server(unit.id, "files", orgId)}${query}`, label: above };
};

const MoreActions = (h: H, { unit, phone, gate }: Place) => {
  const entries = [
    ...(gate("rename").allowed ? [RENAME] : []),
    ...(gate("recipe").allowed && unit.config !== null ? [SAVE] : []),
  ];
  return entries.length === 0
    ? null
    : Menu(h, {
        key: "more",
        props: { label: "More actions", entries, round: phone },
        onEmit: {
          Picked: ({ value }) =>
            value === "save"
              ? ServerMessage.ClickedSaveAsRecipe()
              : ServerMessage.AskedFor({ asking: "rename" }),
        },
        slots: { trigger: null, footer: null },
      });
};

const MissingServer = (h: H, shell: ShellKind, up: ReturnType<typeof upOf>, read: UnitRead) => {
  const gone = isGone(read);
  return Page(h, {
    shell,
    up,
    title: gone ? "Server" : undefined,
    children: [
      gone
        ? Gone(h, { what: "Server", back: { to: paths.fleet, label: "Go home" } })
        : Unread(h, read),
    ],
  });
};

const Heading = (h: H, unit: Catalog.Unit) =>
  h.span
    .class("flex flex-wrap items-center gap-x-2 gap-y-1")
    .children(
      unit.name,
      StateBadge(h, unit, { uptime: true }),
      isRunning(unit) ? null : LastSeen(h, unit.runtime),
    );

export const ServerPageNoDeps = Html.component({
  name: "ServerPage",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    tab: ServerTab,
    search: Schema.String,
    /** The section to mark in the strip: the next one while it loads. */
    marked: Schema.optionalKey(ServerTab),
  }),
  model: ServerModel,
  message: ServerMessage,
  reads: { viewport: Viewport },
  queries: {
    unit: { query: GetUnit, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    project: {
      query: GetProject,
      args: ({ queries }) => {
        const unit = unitOf(queries.unit);
        return unit === null ? undefined : { params: { projectId: unit.projectId } };
      },
    },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(checkOf(props.unitId)) }),
    },
    source: {
      query: GetUnitSource,
      args: ({ props, queries }) => {
        const unit = unitOf(queries.unit);
        return (unit?.config?.process ?? null) === null || unit?.recipeId !== null
          ? undefined
          : { params: { unitId: props.unitId } };
      },
    },
    recipes: { query: ListRecipes, args: () => ({ query: {} }) },
    volumes: {
      query: ListVolumes,
      args: ({ props, queries }) => {
        const unit = unitOf(queries.unit);
        return unit === null ||
          unit.config === null ||
          !(props.tab === "overview" || props.tab === "files" || verbsOf(unit).includes("start"))
          ? undefined
          : { params: { projectId: unit.projectId } };
      },
    },
  },
}).make({
  init: () => ({
    asking: null,
    power: null,
    edit: null,
    deploying: false,
    log: null,
    edited: false,
    problem: null,
    range: "1h",
    pin: null,
  }),
  update: ($, message) => {
    const power = (verb: Verb, { id: unitId, projectId, name }: Shown) =>
      $.model.power === null
        ? $.evolve({
            power: verb,
            asking: (asking) => (asking === "power" || asking === "restart" ? null : asking),
          }).run(
            PowerUnit.make({ unitId, projectId, name, verb }).pipe(
              Command.match({
                onSuccess: () => ServerMessage.SettledPower(),
                onFailure: (problem) => ServerMessage.FailedPower({ verb, problem }),
              }),
            ),
          )
        : $.model;
    const failed = (edit: Edit) => (error: unknown) =>
      ServerMessage.FailedEdit({ edit, problem: problemOf(error) });
    return ServerMessage.match(message, {
      ClickedPower: ({ verb, unit }) => power(verb, unit),
      AskedFor: ({ asking }) => $.evolve({ asking, problem: null }),
      ClickedSaveAsRecipe: () =>
        $.set($.model).run(
          GoTo.make({
            to: paths.newRecipe(RecipeOrigin.Server({ unitId: $.props.unitId })),
          }).pipe(Command.asNoop),
        ),
      ClickedSwitch: () => $.send(ShellDialogs, ask(Asked.SwitchServer())),
      ClosedDialog: () => $.evolve({ asking: null, problem: null }),
      SettledPower: () => $.evolve({ power: null }),
      FailedPower: ({ verb, problem }) =>
        $.evolve({ power: null }).send(ToastProvider, failureNotice(POWER[verb].failure, problem)),
      SubmittedName: ({ name, unit: { id: unitId, projectId, revision } }) =>
        $.model.edit === null
          ? $.evolve({ edit: "rename", problem: null }).run(
              RenameUnit.make({ unitId, projectId, name, revision }).pipe(
                Command.match({
                  onSuccess: () => ServerMessage.SucceededRename(),
                  onFailure: failed("rename"),
                }),
              ),
            )
          : $.model,
      ConfirmedDelete: ({ unit: { id: unitId, projectId, name } }) =>
        $.model.edit === null
          ? $.evolve({ edit: "delete", problem: null }).run(
              DeleteUnit.make({ unitId, projectId, name }).pipe(
                Command.match({
                  onSuccess: () => ServerMessage.SucceededDelete({ name }),
                  onFailure: failed("delete"),
                }),
              ),
            )
          : $.model,
      ClickedDeploy: ({ undo, unit: { id: unitId, projectId, name } }) =>
        $.model.deploying
          ? $.model
          : $.evolve({
              deploying: true,
              asking: (asking) => (asking === "power" ? null : asking),
            }).run(
              DeployUnit.make({
                unitId,
                projectId,
                name,
                request: Redacted.make(undo ? { undo } : {}),
              }).pipe(
                thenRefetched,
                Command.match({
                  onSuccess: () => ServerMessage.SettledDeploy(),
                  onFailure: (error) =>
                    ServerMessage.FailedDeploy({ name, problem: problemOf(error) }),
                }),
              ),
            ),
      SettledDeploy: () => $.evolve({ deploying: false }),
      FailedDeploy: ({ name, problem }) =>
        $.evolve({ deploying: false }).send(
          ToastProvider,
          failureNotice(`Could not deploy ${name}`, problem),
        ),
      ClickedLog: ({ buildId }) => $.evolve({ asking: "log", log: buildId }),
      SawUnsaved: ({ edited }) => $.evolve({ edited }),
      SucceededRename: () =>
        $.evolve({ edit: null, asking: (asking) => (asking === "rename" ? null : asking) }),
      SucceededDelete: ({ name }) =>
        $.evolve({ asking: null, edit: "deleted", problem: null })
          .send(ToastProvider, notice("success", `${name} deleted`))
          .run(
            LeaveServer.make({ unitId: $.props.unitId, home: upOf($.queries).to }).pipe(
              Command.asNoop,
            ),
          ),
      FailedEdit: ({ edit, problem }) =>
        $.model.asking === edit
          ? $.evolve({ edit: null, problem })
          : $.evolve({ edit: null }).send(
              ToastProvider,
              failureNotice(EDIT_FAILURES[edit], problem),
            ),
      PickedRange: ({ value }) => $.evolve({ range: (range) => (isRange(value) ? value : range) }),
      ReadPin: ({ value }) => $.evolve({ pin: value }),
      ClickedRetry: () => $.run(RetryReads.make().pipe(Command.asNoop)),
    });
  },
  subscriptions: ({ model, props }) => [
    ...expecting([model.power, model.edit, model.deploying], (receipt) =>
      receipt === "power"
        ? model.power !== null
        : receipt === "deploy"
          ? model.deploying
          : receipt !== undefined && receipt === model.edit,
    ),
    followChoice(pinKey(props.unitId), (value) => ServerMessage.ReadPin({ value })),
    followUnsaved(SOURCE_FORM, (edited) => ServerMessage.SawUnsaved({ edited })),
  ],
  view: (h, model) => {
    const { queries } = h;
    const { shell } = h.reads.viewport;
    const { unitId, tab: asked, search, marked = asked } = h.props;
    const unit = unitOf(queries.unit);
    const home = upOf(queries);
    if (unit === null) {
      return MissingServer(h, shell, home, queries.unit);
    }
    const phone = shell === "phone";
    const project = retainedQueryValue(queries.project)?.project ?? null;
    const { id, projectId, name, revision } = unit;
    const checks = checkOf(unitId);
    const listed = retainedQueryValue(queries.volumes)?.volumes ?? null;
    const blocked = blockedOf(unit, listed);
    const gate = (check: Checked) =>
      gateOn(check, gateOf(queries.access, checks[check]), blocked[0]);
    const shown = { id, projectId, name, revision };
    const orgId = project?.organisationId ?? null;
    const place: Place = {
      unit,
      shown,
      orgId,
      phone,
      model,
      gate,
      awaitsFiles: blocked.length > 0,
      source: retainedQueryValue(queries.source)?.source ?? null,
      reasons: restartReasons(unit),
    };
    const { reasons } = place;
    const recipe = retainedQueryValue(queries.recipes)?.recipes.find(
      (each) => each.id === unit.recipeId,
    );
    const refused = refusalOf(unit, gate);
    const tab = reachedTab(asked, refused);
    const refusal = refused(tab);
    const paned = tab === "console" || tab === "files";
    const artwork = { id: projectId, accent: project === null ? null : accentOf(project) };
    const up = (tab === "files" ? aboveFolder(unit, search, orgId) : null) ?? home;
    const opensFile = tab === "files" && linkOf(search).file !== null;
    const menu = MoreActions(h, place);
    const subtitle = ServerSubtitle(h, {
      key: "subtitle",
      props: { unit, network: gate("network").state },
    });
    const sections = () => {
      if (refusal !== null)
        return EmptyState(h, {
          icon: "lock",
          title: "You do not have access to this section",
          description: refusal,
        });
      if (tab === "overview")
        return Overview(h, {
          unit,
          orgId,
          phone,
          range: model.range,
          pinned: isPinned(model.pin, unit),
          readsMounts: readsMounts(unit, listed),
          blocked,
          subtitle: [phone ? subtitle : null],
          power: { starting: model.power === "start", locked: model.power !== null },
          gates: {
            start: gate("start"),
            update: gate("update"),
            remove: gate("remove"),
            resize: gate("resize"),
            runs: gate("runs"),
            console: gate("console"),
          },
          readsBackups: gate("files"),
          onPickRange: (value) => ServerMessage.PickedRange({ value }),
          deploying: model.deploying,
          onStart: ServerMessage.ClickedPower({ verb: "start", unit: shown }),
          onUndo: ServerMessage.ClickedDeploy({ undo: true, unit: shown }),
          onLog: (buildId) => ServerMessage.ClickedLog({ buildId }),
          onAsk: (asking) => ServerMessage.AskedFor({ asking }),
        });
      if (tab === "console") return ConsolePanel(h, { key: "console", props: { unit, search } });
      if (project === null) return Waiting(h);
      return ServerSection(h, {
        tab,
        unit,
        orgId: project.organisationId,
        files: {
          search,
          readable: unit.config !== null,
          readsUsage: readsMounts(unit, listed),
          up,
          artwork,
        },
      });
    };
    return Page(h, {
      shell,
      up: opensFile ? home : up,
      title: name,
      stacks: true,
      heading: [Heading(h, unit)],
      phoneHeading: [SwitchHeading(h, unit)],
      artwork,
      leading: [
        UnitTile(h, unit, recipe === undefined ? null : iconOf(recipe), "size-10 rounded-lg"),
      ],
      meta: [phone ? null : subtitle],
      phoneMeta: [
        StatePill(h, unit, { uptime: true }),
        project === null ? null : h.span.class("truncate").children(project.name),
      ],
      actions: [
        h.div
          .class("flex items-center gap-2")
          .attrs({ role: "group", "aria-label": "Server actions" })
          .children(ImageButton(h, place), PowerButtons(h, place), phone ? null : menu),
      ],
      phoneActions: [PhonePower(h, place), phone ? menu : null],
      pane: paned,
      nav: [
        SectionNav(h, {
          label: "Server sections",
          value: marked === asked ? tab : marked,
          items: ServerTab.literals
            .filter((each) => refused(each) === null)
            .map((each) => ({
              id: each,
              label: each === "console" ? consoleOf(unit).label : TAB_LABELS[each],
              to: paths.server(unitId, each, orgId),
            })),
          aside: [tab !== "overview" || phone ? null : RangePicker(h, model.range)],
        }),
      ],
      children: [
        Outdated(h, queries.unit, paned),
        reasons === null ? null : RestartNotice(h, { reasons, phone, onReview: reviewing(phone) }),
        sections(),
        tab === "settings" && refusal === null
          ? Maintenance(h, {
              unit,
              update: gate("update"),
              remove: gate("remove"),
              onAsk: (asking) => ServerMessage.AskedFor({ asking }),
            })
          : null,
        ...Dialogs(h, place),
      ],
    });
  },
});

export const ServerPage = ServerPageNoDeps.pipe(withReceipts);
