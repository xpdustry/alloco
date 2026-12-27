import {
  Backups,
  Builds,
  Bytes,
  Catalog,
  Console,
  Exec,
  Ids,
  RecipeFormat,
  Runtime,
  Sources,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClientError } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { CliExit, EXIT, invalidInput, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Seconds from "./DurationFlags.ts";
import * as Input from "./FileInput.ts";
import { unitForward } from "./PortForwardCommand.ts";
import * as Power from "./PowerCommands.ts";
import * as Readiness from "./ReadinessFlags.ts";
import { accessLogCommand, logsCommand, metricsCommand, runsCommand } from "./RunCommands.ts";

const stateOf = (unit: Catalog.Unit) =>
  `${Render.orDash(unit.observedState)} (wants ${unit.wantedState})`;

/** Only a run that is starting or running has a readiness to speak of. */
const hasRun = (unit: Catalog.Unit) =>
  unit.observedState === "running" || unit.observedState === "starting";

const listedState = (unit: Catalog.Unit) =>
  unit.observedState === "waiting" && unit.runtime.cause !== null
    ? `${stateOf(unit)}: ${unit.runtime.cause}`
    : stateOf(unit);

const readyCell = (unit: Catalog.Unit) => {
  if (!hasRun(unit)) return "-";
  return unit.runtime.ready ? "yes" : "no";
};

const showUnits = Render.answer(Catalog.UnitList, (list) =>
  Render.table(
    ["UNIT", "NAME", "KIND", "STATE", "READY", "LIMITS"],
    Arr.map(list.units, (unit) => [
      unit.id,
      unit.name,
      unit.kind,
      listedState(unit),
      readyCell(unit),
      `${unit.limits.cpuMillis} mCPU, ${Bytes.format(unit.limits.memoryMiB * Bytes.MiB)}`,
    ]),
  ),
);

/** The check as `--ready` spells it, or `undefined` for the default. */
const checkOf = (unit: Catalog.Unit) => {
  const readiness = unit.config?.process?.readiness;
  return readiness === undefined || readiness.type === "running"
    ? undefined
    : Readiness.describe(readiness);
};

const parenthesised = (notes: ReadonlyArray<string | undefined>) => {
  const present = Arr.filter(notes, (note): note is string => note !== undefined);
  return present.length === 0 ? "" : ` (${Arr.join(present, "; ")})`;
};

const readyLine = (unit: Catalog.Unit, now: DateTime.DateTime) => {
  const { ready, readyAt, readinessProbe: probe } = unit.runtime;
  const check = checkOf(unit);
  if (!hasRun(unit)) return `-${parenthesised([check])}`;
  if (ready) return `yes, since ${Render.when(readyAt)}${parenthesised([check])}`;
  const answer =
    probe === null
      ? undefined
      : `last probe ${probe.ok ? "ok" : "failed"} ${Render.age(probe.at, now)} ago: ${Render.orDash(probe.detail)}`;
  return `no${parenthesised([check, answer])}`;
};

const unitLines = (unit: Catalog.Unit, now: DateTime.DateTime) =>
  Render.fields([
    ["id", unit.id],
    ["name", unit.name],
    ["kind", unit.kind],
    ["project", unit.projectId],
    ["state", stateOf(unit)],
    ...(unit.config?.pendingRestart === true
      ? [["pending restart", Arr.join(unit.config.pendingRestartReasons, ", ")] as const]
      : []),
    ["cause", Render.orDash(unit.runtime.cause)],
    ["ready", readyLine(unit, now)],
    ["address", unit.bridgeIp],
    [
      "limits",
      `${unit.limits.cpuMillis} mCPU, ${Bytes.format(unit.limits.memoryMiB * Bytes.MiB)} memory, ${unit.limits.pidsLimit} processes`,
    ],
    ["image", Render.orDash(unit.config?.process?.image)],
    [
      "mounts",
      Arr.join(
        Arr.map(
          unit.config?.mounts ?? [],
          (mount) => `${mount.volumeName}:${mount.target}${mount.readOnly ? " (ro)" : ""}`,
        ),
        ", ",
      ) || "-",
    ],
    ["revision", String(unit.revision)],
  ]);

const showUnit = Render.answer(Catalog.UnitSnapshot, (snapshot, now) =>
  unitLines(snapshot.unit, now),
);
const changeLines = (
  change: Catalog.UnitChange,
  ended: Runtime.Operation | null,
  now: DateTime.Utc,
) => [
  ...unitLines(change.unit, now),
  ...(change.operationId === null
    ? []
    : [
        ended === null
          ? `operation: ${change.operationId}; follow it with: alloco operation wait ${change.operationId}`
          : `operation: ${change.operationId} (done)`,
      ]),
];

/**
 * What `unit create`, `edit` and `rename` print, waited on or not: the change, and under --json its
 * operation as it ended (null when not waited on, or when none ran).
 */
const showChanged = Calls.outcome(Catalog.UnitChange, changeLines);

/**
 * An edit not waited on answers with the server as it is now. One that pins an image or prepares
 * volumes is saved only once its operation ends, so the revision `sent` is still there; it then
 * changes what needs a new container. One saved already (limits applied live) is shown as it is;
 * `sent` is null for an edit that can only be one of those.
 */
const showEdited = (sent: number | null) =>
  Calls.outcome(Catalog.UnitChange, (change, ended, now) =>
    ended !== null || change.operationId === null || change.unit.revision !== sent
      ? changeLines(change, ended, now)
      : [
          `edit pending. Once saved, restart a running server with alloco unit restart ${change.unit.id}`,
          `operation: ${change.operationId}; follow it with: alloco operation wait ${change.operationId}`,
        ],
  );

/** A change answers with the server as it was; once its operation ended, as it is. */
const landed = {
  reread: (api: Client.V1, change: Catalog.UnitChange) =>
    Effect.map(api.catalog.getUnit({ params: { unitId: change.unit.id } }), ({ unit }) => ({
      ...change,
      unit,
    })),
};

const withReadiness = Effect.fn("Units.withReadiness")(function* (
  payload: Catalog.UnitCreate,
  ready: Readiness.Given,
) {
  const readiness = yield* Readiness.overlay(ready, payload.process?.readiness);
  return Option.match(readiness, {
    onNone: () => payload,
    onSome: (check) => ({ ...payload, process: { ...payload.process, readiness: check } }),
  });
});

/** What `unit create` and `unit edit` take, as their help shows it; tests hold each to its schema. */
export const EXAMPLES = {
  create:
    '{"name":"web","kind":"app","process":{"image":"nginx:1.27"},"ports":[{"containerPort":80,"protocol":"tcp","http":true}]}',
  build: '{"name":"api","kind":"app","process":{"buildId":"bld_k7m4t9"}}',
  edit: '{"process":{"cmd":["nginx","-g","daemon off;"]},"limits":{"cpuMillis":500,"memoryMiB":256,"pidsLimit":128}}',
} as const;

const unitCreate = Command.make(
  "create",
  {
    project: Args.projectFlag,
    file: Input.fileArgument(
      "unit.json",
      "Server JSON file with name, kind, process or recipeRevisionId, and optional values, limits, mounts, ports, variables, startsAfter and start",
    ),
    ...Readiness.flags,
  },
  ({ project, file, ...ready }) =>
    Effect.gen(function* () {
      const given = yield* Input.json(Catalog.UnitCreate, file);
      const payload = yield* withReadiness(given, ready);
      const outcome = yield* Calls.sendFollowed(
        (api) => api.catalog.createUnit({ params: { projectId: project }, payload }),
        landed,
      );
      return yield* showChanged(outcome);
    }),
).pipe(
  Command.withDescription(
    "Create a server from JSON. Waits for image pinning, volume setup and recipe installation. With start enabled, the operation finishes once startup is requested. Check readiness with alloco unit get. Use --ready to set the check that dependent servers wait for",
  ),
  Command.withExamples(({ commandPath }) => [
    {
      command: `${Arr.join(commandPath, " ")} --project prj_k7m4t9 web.json`,
      description: `web.json holds ${EXAMPLES.create}`,
    },
    {
      command: `${Arr.join(commandPath, " ")} --project prj_k7m4t9 api.json`,
      description: `Deploy a build with api.json: ${EXAMPLES.build}`,
    },
  ]),
);

const EditFile = Schema.Struct({
  ...Catalog.UnitUpdate.fields,
  revision: Schema.optionalKey(Catalog.UnitUpdate.fields.revision),
});

interface Shorthand extends Readiness.Given {
  readonly image: Option.Option<string>;
  readonly build: Option.Option<Ids.BuildId>;
  readonly cpu: Option.Option<number>;
  readonly memory: Option.Option<number>;
}

/** `--image` or `--build` over the file's process: naming one replaces both. */
const withImage = (edit: typeof EditFile.Type, flags: Shorthand) => {
  const process = Struct.omit(edit.process ?? {}, ["buildId", "image"]);
  if (Option.isSome(flags.image))
    return { ...edit, process: { ...process, image: flags.image.value } };
  if (Option.isSome(flags.build)) {
    return { ...edit, process: { ...process, buildId: flags.build.value } };
  }
  return edit;
};

const resizes = (flags: Shorthand) => Option.isSome(flags.cpu) || Option.isSome(flags.memory);

const withLimits = (edit: typeof EditFile.Type, flags: Shorthand, current: Catalog.UnitLimits) =>
  resizes(flags)
    ? {
        ...edit,
        limits: {
          ...(edit.limits ?? current),
          ...Args.some("cpuMillis", flags.cpu),
          ...Args.some("memoryMiB", flags.memory),
        },
      }
    : edit;

// The file is already decoded: check the edit as it stands, without decoding `values` again.
const decodeEdit = Schema.decodeUnknownEffect(Schema.toType(Catalog.UnitUpdate));

const withCheck = Effect.fn("Units.withCheck")(function* (
  edit: typeof EditFile.Type,
  flags: Shorthand,
  current: Catalog.Unit | undefined,
) {
  const base =
    edit.process?.readiness === undefined
      ? current?.config?.process?.readiness
      : edit.process.readiness;
  const readiness = yield* Readiness.overlay(flags, base);
  return Option.match(readiness, {
    onNone: () => edit,
    onSome: (check) => ({ ...edit, process: { ...edit.process, readiness: check } }),
  });
});

/** The request for `edit` and `flags`, reading the server only for what neither of them says. */
const editRequest = Effect.fn("Units.editRequest")(function* (
  api: Client.V1,
  unitId: Ids.UnitId,
  edit: typeof EditFile.Type,
  flags: Shorthand,
) {
  const imaged = withImage(edit, flags);
  const readsCheck = Readiness.needsBase(flags) && imaged.process?.readiness === undefined;
  const current =
    imaged.revision === undefined || resizes(flags) || readsCheck
      ? (yield* api.catalog.getUnit({ params: { unitId } })).unit
      : undefined;
  const sized = current === undefined ? imaged : withLimits(imaged, flags, current.limits);
  const checked = yield* withCheck(sized, flags, current);
  return yield* decodeEdit({ revision: current?.revision, ...checked }).pipe(
    Effect.catchTags({ SchemaError: (error) => invalidInput("the edit", error) }),
  );
});

const unitEdit = Command.make(
  "edit",
  {
    unit: Args.unit,
    file: Input.fileArgument(
      "edit.json",
      "Path to the fields to change as JSON; `process` fields left out are kept, null resets one (`process.readiness: null` resets it to running)",
    ).pipe(Argument.optional),
    image: Flag.String("image").pipe(
      Flag.withDescription("Run this registry image; the rest of the process is kept"),
      Flag.optional,
    ),
    build: Args.flag(
      "build",
      Ids.BuildId,
      "Build ID (bld_...): run this build's image; the rest of the process is kept",
    ).pipe(Flag.optional),
    cpu: Args.cpu.pipe(Flag.optional),
    memory: Args.memory.pipe(Flag.optional),
    ...Readiness.flags,
    revision: Args.revision,
  },
  ({ unit, file, revision, ...flags }) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.image) && Option.isSome(flags.build)) {
        return yield* usage("pass --image or --build, not both");
      }
      if (
        Option.isNone(file) &&
        Option.isNone(flags.image) &&
        Option.isNone(flags.build) &&
        !resizes(flags) &&
        !Readiness.given(flags)
      ) {
        return yield* usage(
          "name what to change: an edit.json, --image, --build, --cpu, --memory, --ready or --ready-timeout",
        );
      }
      const given = Option.isNone(file) ? {} : yield* Input.json(EditFile, file.value, "strict");
      const edit = { ...given, ...Args.some("revision", revision) };
      let sent: number | null = null;
      const outcome = yield* Calls.sendFollowed(
        (api) =>
          Effect.flatMap(editRequest(api, unit, edit, flags), (payload) => {
            const stages =
              payload.process !== undefined ||
              payload.mounts !== undefined ||
              payload.recipeRevisionId !== undefined;
            sent = stages ? payload.revision : null;
            return api.catalog.updateUnit({ params: { unitId: unit }, payload });
          }),
        landed,
      );
      return yield* showEdited(sent)(outcome);
    }),
).pipe(
  Command.withDescription(
    "Edit a server's name, limits, process, recipe revision, start order or mounts. Flags override the JSON file. The CLI reads the current revision unless you supply one. Saving waits for image and volume preparation and applies live limits. Restart to apply pending changes. --ready replaces the check for the next start. --ready-timeout alone keeps the check. Switching recipe revisions replaces only the server variables supplied in values",
  ),
  Command.withExamples(({ commandPath }) => [
    {
      command: `${Arr.join(commandPath, " ")} unt_k7m4t9 --build bld_k7m4t9`,
      description:
        "Switch to a build's image and keep other process settings. Restart a running server to apply",
    },
    {
      command: `${Arr.join(commandPath, " ")} unt_k7m4t9 edit.json`,
      description: `edit.json holds ${EXAMPLES.edit}`,
    },
  ]),
);

/**
 * The volumes a server mounts, as far as the caller may read them; none when it may not. A node
 * that cannot be reached ends the command here rather than making the delete wait for it again.
 */
const mountsOf = (unitId: Ids.UnitId) =>
  Calls.call(
    Client.connect.pipe(
      Effect.flatMap((api) =>
        api.catalog.getUnit({ params: { unitId } }).pipe(
          Effect.map(({ unit }) => unit.config?.mounts ?? []),
          Effect.catchIf(
            (error) => !(HttpClientError.isHttpClientError(error) && error.response === undefined),
            () => Effect.succeed([]),
          ),
        ),
      ),
    ),
  );

/** What `unit delete` answers: the server, and the operation that deletes it. */
const Deleting = Schema.Struct({ unitId: Ids.UnitId, operationId: Ids.OperationId });

const showDeleted = Calls.outcome(Deleting, ({ unitId, operationId }, ended) => [
  ended === null
    ? `deleting ${unitId}; ${Calls.startedLine(operationId)}`
    : `deleted ${unitId} (${operationId})`,
]);

const unitDelete = Command.make("delete", { unit: Args.unit }, ({ unit }) =>
  Effect.gen(function* () {
    // Under --json the answer is the wire's own: nothing to add, so nothing to read first.
    const json = yield* Settings.Json;
    const mounts = json ? [] : yield* mountsOf(unit);
    const { answer, operation } = yield* Calls.sendFollowed(
      (api) => api.catalog.deleteUnit({ params: { unitId: unit } }),
      { handles: { unitId: unit } },
    );
    yield* showDeleted({ answer: { unitId: unit, operationId: answer.operationId }, operation });
    if (mounts.length === 0) return;
    const kept = Arr.dedupeWith(mounts, (one, other) => one.volumeId === other.volumeId);
    yield* Render.out(
      `mounted volumes: ${Arr.join(
        Arr.map(kept, (mount) => `${mount.volumeName} (${mount.volumeId})`),
        ", ",
      )}. After deletion, use alloco volume delete VOLUME to remove a remaining volume`,
    );
  }),
).pipe(
  Command.withDescription(
    "Stop and delete a server. Volumes stay unless setup never finished. In that case alloco also removes volumes created during setup if no other server or backup needs them",
  ),
);

const recipeEndpointOf = (api: Client.V1, phase: RecipeFormat.Phase) => {
  const endpoints = {
    install: api.runtime.runInstall,
    update: api.runtime.runUpdate,
    reinstall: api.runtime.runReinstall,
  } satisfies Readonly<Record<RecipeFormat.Phase, unknown>>;
  return endpoints[phase];
};

const RAN: Readonly<Record<RecipeFormat.Phase, string>> = {
  install: "installed",
  update: "updated",
  reinstall: "reinstalled",
};

const recipeRun = (phase: RecipeFormat.Phase, description: string) =>
  Command.make(phase, { unit: Args.unit }, ({ unit }) =>
    Calls.sendFollowed((api) => recipeEndpointOf(api, phase)({ params: { unitId: unit } })).pipe(
      Effect.flatMap(
        Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
          ended === null
            ? `${phase} of ${unit}: ${Calls.startedLine(operationId)}`
            : `${RAN[phase]} ${unit} (${operationId})`,
        ]),
      ),
    ),
  ).pipe(
    Command.withDescription(
      `${description}. Waits for the steps to finish and requests restarts without waiting for readiness`,
    ),
  );

const deployed = Effect.fn("Units.deployed")(function* (
  unit: Ids.UnitId,
  payload: Sources.DeployRequest,
) {
  const api = yield* Client.connect;
  const waiting = yield* Calls.waiting;
  const limit = yield* Settings.Timeout;
  const started = yield* Clock.currentTimeMillis;
  const left = Effect.map(Clock.currentTimeMillis, (now) =>
    Option.map(limit, (duration) => Duration.subtract(duration, Duration.millis(now - started))),
  );
  const timedOut = {
    code: EXIT.waitTimedOut,
    wire: { title: "wait timed out", unitId: unit },
    lines: [
      `error: stopped waiting; the deploy of ${unit} may still be in progress`,
      `  check with: alloco unit get ${unit}`,
    ],
  };
  const notSent = {
    code: EXIT.waitTimedOut,
    wire: { title: "not sent", unitId: unit },
    lines: [`error: --timeout passed before the deploy of ${unit} was sent; nothing was deployed`],
  };
  const bounded = <B, E, R>(effect: Effect.Effect<B, E, R>, late: Calls.Refusal = timedOut) =>
    Effect.flatMap(left, (remaining) =>
      Option.match(remaining, {
        onNone: () => effect,
        onSome: (duration) =>
          Effect.flatMap(Effect.timeoutOption(effect, duration), (got) =>
            Option.isSome(got) ? Effect.succeed(got.value) : Calls.refuseWith(late),
          ),
      }),
    );
  // The run to see replaced. A server wanted stopped only takes the image at its next start.
  const before = waiting
    ? yield* bounded(Calls.call(Power.restartable(api, unit)), notSent)
    : Option.none<Ids.RunId | null>();
  const answer = yield* bounded(
    Calls.call(api.runtime.deployUnit({ params: { unitId: unit }, payload })),
  );
  const outcome = yield* Calls.followed(api, answer).pipe(
    Effect.provideServiceEffect(Settings.Timeout, left),
  );
  if (Option.isNone(before) || outcome.operation === null) {
    return { outcome, ended: "deployed" } as const;
  }
  const after = yield* bounded(Calls.call(Power.restartable(api, unit)));
  const kept = before.value !== null && Option.getOrNull(after) === before.value;
  const { operationId } = answer;
  yield* Power.readyAfter(
    api,
    unit,
    { operationId, previous: kept ? null : before.value },
    payload.undo === true
      ? []
      : [
          `  go back with: alloco unit deploy ${unit} --undo`,
          "  An undo changes the image, not the volumes: check that the older image can read them.",
        ],
  ).pipe(Effect.provideServiceEffect(Settings.Timeout, left));
  return { outcome, ended: kept ? "unchanged" : "ready" } as const;
});

const releaseLine = (release: Sources.UnitRelease | null) => {
  if (release === null) return "-";
  const { image, buildId, ref, commit, deployedAt } = release;
  const version = commit === null ? image : `${ref ?? ""}@${commit.slice(0, 7)} (${buildId})`;
  return `${version}, since ${Render.when(deployedAt)}`;
};

const sourceLine = (source: Sources.UnitSource | null) => {
  switch (source?.kind) {
    case undefined:
      return "-";
    case "image":
      return `image ${source.image}`;
    case "recipe":
      return `recipe ${source.recipeRevisionId}`;
    case "git":
      return `${source.repository} at ${source.ref}, ${source.context}/${source.dockerfile}`;
  }
};

const showSource = Render.answer(Sources.UnitSourceSnapshot, ({ source: view }) =>
  Render.fields([
    ["source", sourceLine(view.source)],
    ["runs", releaseLine(view.running ?? view.current)],
    ["next start", view.running === null ? "-" : releaseLine(view.current)],
    ["before", releaseLine(view.previous)],
    [
      "last deploy",
      view.deploy === null ? "-" : `${view.deploy.state} (${view.deploy.operationId})`,
    ],
    ["build", Render.orDash(view.deploy?.buildId ?? null)],
    ["error", Render.orDash(view.deploy?.error ?? null)],
  ]),
);

const unitSource = Command.make("source", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.runtime.getUnitSource({ params: { unitId: unit } }), showSource),
).pipe(
  Command.withDescription(
    "Show where a server's image comes from, what it runs, what an undo goes back to, and its last deploy",
  ),
);

const showDeploy = (how: "deployed" | "unchanged" | "ready") =>
  Calls.outcome(Sources.DeployResult, ({ unitId, operationId, buildId }, ended) => {
    if (ended === null) return [`${unitId}: deploying; ${Calls.startedLine(operationId)}`];
    if (how === "unchanged") return [`${unitId} already runs the latest image; nothing restarted`];
    return [
      `${unitId}: deployed${buildId === null ? "" : ` ${buildId}`} (${operationId})${how === "ready" ? ", ready" : ""}`,
    ];
  });

const gitFlags = {
  repository: Args.flag("repository", Builds.Repository, "Follow this HTTPS clone URL").pipe(
    Flag.optional,
  ),
  ref: Args.flag("ref", Builds.BuildRef, "Follow this branch, tag, or full commit SHA").pipe(
    Flag.optional,
  ),
  context: Args.flag(
    "context",
    Builds.BuildCreate.fields.context.schema,
    "Build context directory inside the repository",
  ).pipe(Flag.optional),
  dockerfile: Args.flag(
    "dockerfile",
    Builds.BuildCreate.fields.dockerfile.schema,
    "Dockerfile path relative to the context",
  ).pipe(Flag.optional),
  integrationId: Args.flag(
    "integration",
    Ids.IntegrationId,
    "Git integration ID (int_...) for a private repository",
  ).pipe(Flag.optional),
};

const unitDeploy = Command.make(
  "deploy",
  {
    unit: Args.unit,
    undo: Flag.Boolean("undo").pipe(
      Flag.withDescription(
        "Go back to the image before, without those that never became ready. Volumes stay as they are",
      ),
      Flag.withDefault(false),
    ),
    image: Args.flag("image", Catalog.ImageName, "Switch to this registry image").pipe(
      Flag.optional,
    ),
    ...gitFlags,
  },
  ({ unit, undo, image, repository, ref, context, dockerfile, integrationId }) =>
    Effect.gen(function* () {
      const git = {
        ...Args.some("repository", repository),
        ...Args.some("ref", ref),
        ...Args.some("context", context),
        ...Args.some("dockerfile", dockerfile),
        ...Args.some("integrationId", integrationId),
      };
      const changesGit = Object.keys(git).length > 0;
      if (Arr.filter([undo, Option.isSome(image), changesGit], (each) => each).length > 1) {
        return yield* usage("Give only one of --undo, --image, or a Git source.");
      }
      const payload: Sources.DeployRequest = undo
        ? { undo: true }
        : Option.isSome(image)
          ? { source: { kind: "image", image: image.value } }
          : changesGit
            ? { source: { kind: "git", ...git } }
            : {};
      const { outcome, ended } = yield* deployed(unit, payload);
      yield* showDeploy(ended)(outcome);
    }),
).pipe(
  Command.withDescription(
    "Deploy the latest version of the server's source: build its Git ref or check its image tag, then restart on the result. Flags change the source; --undo goes back to the image before",
  ),
);

const unitList = Command.make("list", Args.projectEither, (given) =>
  Effect.flatMap(Args.theProject(given), (projectId) =>
    Calls.read((api) => api.catalog.listUnits({ params: { projectId } }), showUnits),
  ),
).pipe(Command.withDescription("List units in a project"));

const unitGet = Command.make("get", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.catalog.getUnit({ params: { unitId: unit } }), showUnit),
).pipe(Command.withDescription("Show unit state, limits, process, and mounts"));

// One line each: the renderer escapes a newline inside a line.
const showDraft = Render.answer(Catalog.RecipeDraft, (draft) => [
  ...draft.yaml.trimEnd().split("\n"),
  ...Arr.map(draft.leftOut, (line) => `# left out: ${line}`),
  ...Arr.map(draft.copied, (line) => `# copied as written, review it: ${line}`),
  ...Arr.map(
    draft.problems,
    (problem) => `# to fix before saving: ${RecipeFormat.issueText(problem)}`,
  ),
]);

const unitRecipeDraft = Command.make("recipe-draft", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.catalog.draftUnitRecipe({ params: { unitId: unit } }), showDraft),
).pipe(
  Command.withDescription(
    "Draft a recipe from a server without encrypted secrets, host ports or volume data. Review plain values before sharing",
  ),
);

const unitRename = Command.make(
  "rename",
  { unit: Args.unit, name: Args.newName, revision: Args.revision },
  ({ unit, name, revision }) =>
    Calls.reviseFollowed(
      revision,
      (api) =>
        Effect.map(api.catalog.getUnit({ params: { unitId: unit } }), (read) => read.unit.revision),
      (api, based) =>
        api.catalog.updateUnit({
          params: { unitId: unit },
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showChanged)),
).pipe(Command.withDescription("Rename a unit"));

const showSent = Render.answer(Console.ConsoleCommandSent, (sent) => [
  `sent (seq ${sent.seq}); pass --after ${sent.seq} to console output to read replies`,
]);

const consoleSend = Command.make(
  "send",
  {
    unit: Args.unit,
    command: Argument.String("command").pipe(
      Argument.withDescription("Command line to send to stdin"),
      Argument.atLeast(1),
    ),
  },
  ({ unit, command }) =>
    Calls.send((api) =>
      api.console.sendConsoleCommand({
        params: { unitId: unit },
        payload: { command: Arr.join(command, " ") },
      }),
    ).pipe(Effect.flatMap(showSent)),
).pipe(Command.withDescription("Send a command to a running unit's console"));

const showOutput = Render.answer(Console.ConsoleOutput, (output) => [
  ...(output.truncated ? ["(older lines after cursor were pruned)"] : []),
  ...Arr.map(output.lines, (line) =>
    Render.program(`${line.seq} ${line.stream === "stdin" ? "> " : ""}${line.text}`),
  ),
  `(latest line ${output.latestSeq})`,
]);

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const consoleOutput = Command.make(
  "output",
  {
    unit: Args.unit,
    after: Flag.Int("after").pipe(
      Flag.withDescription("Return lines after this sequence number"),
      Flag.mapEffect(Args.parse(Seq)),
      Flag.optional,
    ),
    before: Flag.Int("before").pipe(
      Flag.withDescription(
        "Return the newest lines before this sequence number, to read further back",
      ),
      Flag.mapEffect(Args.parse(Seq)),
      Flag.optional,
    ),
    limit: Args.outputLimit("Maximum lines to return"),
  },
  ({ unit, after, before, limit }) =>
    Calls.read(
      (api) =>
        api.console.readConsoleOutput({
          params: { unitId: unit },
          query: {
            ...Args.some("after", after),
            ...Args.some("before", before),
            ...Args.some("limit", limit),
          },
        }),
      showOutput,
    ),
).pipe(Command.withDescription("Read console output lines from a unit"));

/** What `timeout(1)` exits with when its command ran out of time. */
const TIMED_OUT = 124;

const ENV_ENTRY = /^([A-Za-z_][A-Za-z0-9_]{0,127})=(.*)$/su;

// Never the text itself: it may be a secret without its key.
const badEnv = CliError.ValidationError.make({
  message:
    "invalid --env: expected KEY=VALUE, or KEY alone for a variable set where alloco runs, the key in letters, digits and _",
});

const envEntry = (given: string) => {
  const match = ENV_ENTRY.exec(`${given}${given.includes("=") ? "" : "="}`);
  const key = match?.[1];
  if (key === undefined) return Effect.fail(badEnv);
  if (given.includes("=")) return Effect.succeed({ key, value: match?.[2] ?? "" });
  return Config.String(key).pipe(
    Effect.catch(() =>
      Effect.flatMap(Input.isSetEmpty(key), (empty) =>
        empty ? Effect.succeed("") : Effect.fail(badEnv),
      ),
    ),
    Effect.map((value) => ({ key, value })),
  );
};

/** A program's output, byte for byte unless a terminal would be the one to read it. */
const passOn = Effect.fn("Units.passOn")(function* (text: string, to: "stdout" | "stderr") {
  if (text === "") return;
  if (yield* to === "stdout" ? Render.Interactive : Render.InteractiveErr) {
    const shown = text.endsWith("\n") ? text.slice(0, -1) : text;
    return yield* (to === "stdout" ? Render.out : Render.err)(Render.program(shown));
  }
  const stdio = yield* Stdio.Stdio;
  const sink =
    to === "stdout" ? stdio.stdout({ endOnDone: false }) : stdio.stderr({ endOnDone: false });
  return yield* Stream.run(Stream.make(text), sink);
});

const showExec = Effect.fn("Units.showExec")(function* (result: Exec.ExecResult) {
  if (yield* Settings.Json) {
    yield* Render.json(result);
  } else {
    yield* passOn(result.stdout, "stdout");
    yield* passOn(result.stderr, "stderr");
    if (result.stdoutTruncated || result.stderrTruncated) {
      yield* Render.err("(output past the size limit was dropped)");
    }
    if (result.timedOut) {
      yield* Render.err(
        result.killed
          ? "error: the command ran out of time and was killed"
          : "error: the command ran out of time; killing it was not confirmed, so it may still be running",
      );
    }
  }
  const code = result.timedOut ? TIMED_OUT : (result.exitCode ?? TIMED_OUT);
  if (code !== 0) return yield* CliExit.make({ code });
});

const unitExec = Command.make(
  "exec",
  {
    unit: Args.unit,
    command: Argument.String("command").pipe(
      Argument.withDescription("Program and arguments, after --; no shell, wrap in sh -c for one"),
      Argument.atLeast(1),
    ),
    workdir: Flag.String("workdir").pipe(
      Flag.withMetavar("DIR"),
      Flag.withDescription("Absolute directory to run in; the container's own by default"),
      Flag.optional,
    ),
    env: Flag.String("env").pipe(
      Flag.withMetavar("KEY[=VALUE]"),
      Flag.withDescription(
        "Variable to add for this command (repeatable). For a secret pass KEY alone, which reads $KEY and keeps the value out of process lists",
      ),
      Flag.atLeast(0),
      Flag.mapEffect((given) => Effect.forEach(given, envEntry, { concurrency: 1 })),
    ),
    limit: Seconds.flag("time-limit", "Kill the command after this long (default 1m)", {
      min: Exec.EXEC_BOUNDS.timeoutMs.min / 1000,
      max: Exec.EXEC_BOUNDS.timeoutMs.max / 1000,
    }).pipe(Flag.optional),
  },
  ({ unit, command, workdir, env, limit }) =>
    Calls.send((api) =>
      api.console.execInUnit({
        params: { unitId: unit },
        payload: {
          cmd: command,
          ...Args.some("workdir", workdir),
          ...(env.length === 0 ? {} : { env }),
          ...Args.some(
            "timeoutMs",
            Option.map(limit, (seconds) => seconds * 1000),
          ),
        },
      }),
    ).pipe(Effect.flatMap(showExec)),
).pipe(
  Command.withDescription(
    "Run a command in a running unit's container as its user, print its output, and exit with its exit code (124 if it ran out of time). Needs console.exec on the unit",
  ),
);

const consoleCommand = Command.make("console").pipe(
  Command.withDescription("Interact with a unit's console"),
  Command.withSubcommands([consoleSend, consoleOutput]),
);

export const unit = Command.make("unit").pipe(
  Command.withDescription("Manage units, power state, consoles, logs, runs, and metrics"),
  Command.withSubcommands([
    unitList,
    unitGet,
    unitCreate,
    unitEdit,
    unitRename,
    unitDelete,
    unitRecipeDraft,
    recipeRun("install", "Install the server's recipe or retry failed setup"),
    recipeRun("update", "Back up writable volumes and run the recipe's update steps"),
    recipeRun(
      "reinstall",
      "Back up writable volumes, delete the paths listed in the recipe's wipe section and reinstall",
    ),
    unitSource,
    unitDeploy,
    Power.command("start", "Start a server and wait for it to become ready or fail", "start"),
    Power.command("stop", "Stop a server and wait for shutdown", "stop"),
    Power.command(
      "restart",
      "Restart a server and wait for the new run to become ready or fail",
      "restart",
    ),
    Power.command("cancel-wait", "Cancel a server's wait on startup dependencies", "cancel_wait"),
    consoleCommand,
    unitExec,
    unitForward,
    logsCommand,
    accessLogCommand,
    runsCommand,
    metricsCommand,
  ]),
);
