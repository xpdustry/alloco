import { Backups, Builds as Wire, Bytes, Ids, System } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { CliExit, EXIT, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Input from "./FileInput.ts";

const sourceOf = (build: Wire.Build) =>
  `${build.repository}@${build.commit === null ? build.ref : build.commit.slice(0, 7)}`;

const showBuilds = Render.answer(Wire.BuildList, (list) => [
  ...Render.table(
    ["BUILD", "STATE", "SOURCE", "CREATED"],
    Arr.map(list.builds, (build) => [
      build.id,
      build.state,
      sourceOf(build),
      Render.when(build.createdAt),
    ]),
  ),
  ...(list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]),
]);

const imageOf = (build: Wire.Build) => {
  if (build.imageId === null) return "-";
  const size = build.imageBytes === null ? "" : ` (${Bytes.format(build.imageBytes)})`;
  return `${build.imageId}${size}${build.imageAvailable ? "" : ", pruned"}`;
};

const argsLine = (args: Wire.Build["args"]) => {
  const shown = Arr.map(Object.entries(args), ([name, arg]) =>
    arg.secret ? `${name} (secret)` : `${name}=${arg.value ?? ""}`,
  );
  return shown.length === 0 ? "-" : Arr.join(shown, ", ");
};

const buildLines = (build: Wire.Build) =>
  Render.fields([
    ["id", build.id],
    ["project", build.projectId],
    ["repository", build.repository],
    ["ref", build.ref],
    ["commit", Render.orDash(build.commit)],
    ["context", build.context],
    ["dockerfile", build.dockerfile],
    ["integration", Render.orDash(build.integrationId)],
    ["args", argsLine(build.args)],
    ["state", build.state],
    ["error", Render.orDash(build.error)],
    ["image", imageOf(build)],
    ["operation", build.operationId],
    ["actor", build.actor],
    ["created", Render.when(build.createdAt)],
    ["finished", Render.when(build.finishedAt)],
  ]);

const showBuild = Render.answer(Wire.BuildSnapshot, (snapshot) => buildLines(snapshot.build));

const logHint = (buildId: Ids.BuildId) =>
  `stream its log with: alloco build log ${buildId} --follow`;

const showStarted = Calls.outcome(Wire.BuildAccepted, ({ operationId, buildId }, ended) => [
  ended === null
    ? `started ${buildId} (${operationId}); ${logHint(buildId)}`
    : `built ${buildId} (${operationId})`,
]);
const showCancelled = Calls.outcome(Wire.Build, (build) => buildLines(build));

const buildId = Args.argument("build", Ids.BuildId, "Build ID (bld_...)");

const buildList = Command.make(
  "list",
  {
    project: Args.projectFlag,
    before: Args.flag("before", Ids.BuildId, "Pagination cursor (bld_...)").pipe(Flag.optional),
    limit: Args.limit,
    deployable: Flag.Boolean("deployable").pipe(
      Flag.withDescription("Only successful builds whose image is still on the node"),
      Flag.withDefault(false),
    ),
  },
  ({ project, before, limit, deployable }) =>
    Calls.read(
      (api) =>
        api.builds.listBuilds({
          params: { projectId: project },
          query: {
            ...(deployable ? { deployable } : {}),
            ...Args.some("before", before),
            ...Args.some("limit", limit),
          },
        }),
      showBuilds,
    ),
).pipe(Command.withDescription("List builds in a project, newest first"));

const buildGet = Command.make("get", { id: buildId }, ({ id }) =>
  Calls.read((api) => api.builds.getBuild({ params: { buildId: id } }), showBuild),
).pipe(Command.withDescription("Show build details, commit, state, and image"));

const decodeName = Schema.decodeUnknownOption(Wire.BuildArgName);
const decodeValue = Schema.decodeUnknownOption(Wire.BuildArgValue);

const NO_RAW_SECRET =
  "a secret never goes on the command line. Pass NAME to read $NAME, or NAME=@FILE (- for stdin)";

/** Where one `--arg` or `--secret-arg` takes its value from. */
type Source =
  | { readonly from: "given"; readonly value: string }
  | { readonly from: "file"; readonly path: string }
  | { readonly from: "env" };

/** `NAME=VALUE`, `NAME=@FILE`, and for a secret also a bare `NAME` (its environment variable). */
const argSourceOf = Effect.fn("Builds.argSourceOf")(function* (flag: string, given: string) {
  const eq = given.indexOf("=");
  const name = eq === -1 ? given : given.slice(0, eq);
  if (Option.isNone(decodeName(name))) {
    return yield* flag === "secret-arg"
      ? Input.refuseSecret(
          flag,
          "the name before = takes letters, digits and _, and does not start with a digit",
        )
      : usage(`--${flag} ${given}: ${name || "the name"} is not a valid argument name`);
  }
  if (eq === -1 && flag !== "secret-arg") {
    return yield* usage(`--${flag} ${given}: give NAME=VALUE or NAME=@FILE`);
  }
  const rest = given.slice(eq + 1);
  if (eq !== -1 && flag === "secret-arg" && !rest.startsWith("@")) {
    return yield* Input.refuseSecret(flag, NO_RAW_SECRET);
  }
  const source: Source =
    eq === -1
      ? { from: "env" }
      : rest.startsWith("@")
        ? { from: "file", path: rest.slice(1) }
        : { from: "given", value: rest };
  return [name, source] as const;
});

const plainFile = Effect.fn("Builds.plainFile")(function* (
  flag: string,
  name: string,
  path: string,
) {
  const read = yield* Input.bounded(path, Wire.MAX_BUILD_ARG_BYTES + 2);
  if (Option.isSome(read)) return Input.withoutNewline(read.value);
  return yield* usage(
    `--${flag} ${name}: ${path === Input.STDIN ? "stdin" : path} holds more than ${Wire.MAX_BUILD_ARG_BYTES} bytes`,
  );
});

const readValue = (flag: string, name: string, source: Source) => {
  switch (source.from) {
    case "given":
      return Effect.succeed(source.value);
    case "file":
      return flag === "secret-arg"
        ? Input.secretFile(flag, source.path, Wire.MAX_BUILD_ARG_BYTES)
        : plainFile(flag, name, source.path);
    case "env":
      return Input.secretVariable(flag, name);
  }
};

const valueOf = Effect.fn("Builds.valueOf")(function* (flag: string, name: string, source: Source) {
  const value = yield* readValue(flag, name, source);
  if (Option.isNone(decodeValue(value))) {
    return yield* Input.refuseSecret(
      flag,
      `a value takes at most ${Wire.MAX_BUILD_ARG_BYTES} bytes, without NUL`,
    );
  }
  return value;
});

/** Each `--<flag>` as a name and its value; a name given twice is refused. */
const valuesOf = Effect.fn("Builds.valuesOf")(function* (
  flag: string,
  given: ReadonlyArray<string>,
) {
  const sources = yield* Effect.forEach(given, (one) => argSourceOf(flag, one), { concurrency: 1 });
  const names = Arr.map(sources, ([name]) => name);
  if (new Set(names).size < names.length) {
    return yield* Input.refuseSecret(flag, "a name is given twice");
  }
  const values = yield* Effect.forEach(
    sources,
    ([name, source]) => Effect.map(valueOf(flag, name, source), (value) => [name, value] as const),
    { concurrency: 1 },
  );
  return Object.fromEntries(values);
});

/** `--arg`s and `--secret-arg`s as one set of arguments; a name given as both is refused. */
const argsOf = Effect.fn("Builds.argsOf")(function* (
  plain: ReadonlyArray<string>,
  secret: ReadonlyArray<string>,
) {
  const shown = yield* valuesOf("arg", plain);
  const hidden = yield* valuesOf("secret-arg", secret);
  const both = Arr.filter(Object.keys(shown), (name) => name in hidden);
  if (both.length > 0) {
    return yield* usage(`${Arr.join(both, ", ")} is given as both --arg and --secret-arg.`);
  }
  const args: Wire.BuildArgInputs = {
    ...Record.map(shown, (value): Wire.BuildArgInput => ({ value })),
    ...Record.map(hidden, (value): Wire.BuildArgInput => ({ value, secret: true })),
  };
  return Object.keys(args).length === 0 ? Option.none() : Option.some(args);
});

const argFlag = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(`${description} (repeatable)`),
    Flag.atLeast(0),
  );

const buildCreate = Command.make(
  "create",
  {
    project: Args.projectFlag,
    repository: Args.flag("repository", Wire.Repository, "HTTPS clone URL without credentials"),
    ref: Args.flag("ref", Wire.BuildCreate.fields.ref, "Branch, tag, or full commit SHA to build"),
    context: Args.flag(
      "context",
      Wire.BuildCreate.fields.context.schema,
      "Build context directory inside the repository (default: .); only . includes .git, its history and tags",
    ).pipe(Flag.optional),
    dockerfile: Args.flag(
      "dockerfile",
      Wire.BuildCreate.fields.dockerfile.schema,
      "Dockerfile path relative to --context (default: Dockerfile)",
    ).pipe(Flag.optional),
    integration: Args.flag(
      "integration",
      Ids.IntegrationId,
      "Git integration ID (int_...) for private repositories",
    ).pipe(Flag.optional),
    arg: argFlag(
      "arg",
      "NAME=VALUE",
      "A build argument (ARG); NAME=@FILE reads the value from FILE (- for stdin, one trailing newline dropped)",
    ),
    secretArg: argFlag(
      "secret-arg",
      "NAME[=@FILE]",
      "A BuildKit secret, mounted only for the RUN --mount=type=secret,id=NAME steps that request it and never shown again: NAME reads $NAME, NAME=@FILE reads FILE (- for stdin, one trailing newline dropped). NAME=VALUE is refused",
    ),
    argsFrom: Args.flag(
      "args-from",
      Ids.BuildId,
      "Start from this earlier build's arguments, secret ones included (bld_...)",
    ).pipe(Flag.optional),
  },
  ({ project, repository, ref, context, dockerfile, integration, arg, secretArg, argsFrom }) =>
    Effect.gen(function* () {
      const args = yield* argsOf(arg, secretArg);
      return yield* Calls.sendFollowed(
        (api) =>
          api.builds.createBuild({
            params: { projectId: project },
            payload: {
              repository,
              ref,
              ...Args.some("context", context),
              ...Args.some("dockerfile", dockerfile),
              ...Args.some("integrationId", integration),
              ...Args.some("args", args),
              ...Args.some("argsFrom", argsFrom),
            },
          }),
        {
          // A build takes minutes: its ID comes first, for its log, or to pick it up again.
          accepted: ({ buildId, operationId }) =>
            Render.err(`building ${buildId} (${operationId}); ${logHint(buildId)}`),
        },
      );
    }).pipe(Effect.flatMap(showStarted)),
).pipe(
  Command.withDescription(
    "Build an image from a Git repository's Dockerfile. Prints the build ID on stderr and waits for the image to be stored. Deploy separately with unit create or unit edit --build",
  ),
);

const showPage = Render.answer(Wire.BuildLog, (log) => [
  ...Arr.map(log.entries, (entry) => entry.text),
  ...(log.done ? [] : [`(continue with --after ${log.next})`]),
]);

const follow = Effect.fnUntraced(function* (
  api: Client.V1,
  id: Ids.BuildId,
  after: Option.Option<number>,
) {
  const json = yield* Settings.Json;
  const interval = yield* Calls.PollInterval;
  const next = yield* Ref.make(after);
  const epoch = yield* Ref.make(Option.none<string>());
  const page = Effect.gen(function* () {
    const from = yield* Ref.get(next);
    const counted = yield* Ref.get(epoch);
    const log = yield* Calls.call(
      api.builds.readBuildLog({
        params: { buildId: id },
        query: { ...Args.some("after", from), ...Args.some("epoch", counted) },
      }),
    );
    yield* Ref.set(epoch, Option.some(log.epoch));
    // Advance the cursor uninterruptibly with printing so Ctrl-C never skips or duplicates lines.
    const printed = <R>(print: Effect.Effect<void, never, R>, seq: number) =>
      Effect.uninterruptible(Effect.andThen(print, Ref.set(next, Option.some(seq))));
    if (json) {
      if (log.entries.length > 0 || log.done || log.reset) {
        yield* printed(showPage(log), log.next);
      }
    } else {
      if (log.reset) {
        yield* Render.err(`== log renumbered for ${id}; replaying from the start`);
      }
      for (const entry of log.entries)
        yield* printed(Render.out(Render.program(entry.text)), entry.seq);
    }
    yield* Ref.set(next, Option.some(log.next));
    return log;
  });
  const stopped = Effect.flatMap(Ref.get(next), (at) =>
    Render.err(
      `stopped following ${id}${Option.match(at, {
        onNone: () => "",
        onSome: (seq) => `; resume with: alloco build log ${id} --after ${seq}`,
      })}`,
    ),
  );
  const limit = yield* Settings.Timeout;
  const completed = Effect.gen(function* () {
    for (;;) {
      const log = yield* page;
      if (log.done) break;
      if (log.entries.length === 0) yield* Effect.sleep(interval);
    }
    return yield* Calls.call(api.builds.getBuild({ params: { buildId: id } }));
  });
  return yield* Effect.gen(function* () {
    // `--timeout` stops following, as Ctrl-C does; the build keeps going.
    const result = yield* Option.match(limit, {
      onNone: () => Effect.asSome(completed),
      onSome: (duration) => Effect.timeoutOption(completed, duration),
    });
    if (Option.isNone(result)) {
      yield* stopped;
      return yield* CliExit.make({ code: EXIT.waitTimedOut });
    }
    const { build: ended } = result.value;
    if (!json) {
      yield* Render.out(`== ${id} ${ended.state}${ended.error === null ? "" : `: ${ended.error}`}`);
    }
    if (ended.state !== "succeeded") return yield* CliExit.make({ code: EXIT.failed });
  }).pipe(
    Effect.onInterrupt(() => stopped),
    Effect.provideService(Render.Compact, json),
  );
});

const buildLog = Command.make(
  "log",
  {
    id: buildId,
    after: Flag.Int("after").pipe(
      Flag.withDescription("Return lines after this sequence number"),
      Flag.mapEffect(Args.parse(Wire.BuildLogEntry.fields.seq, "--after")),
      Flag.optional,
    ),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription(
        "Stream log output until the build finishes; exit 1 unless it succeeded, 8 after --timeout",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ id, after, follow: following }) =>
    following
      ? Effect.flatMap(Client.connect, (api) => follow(api, id, after))
      : Calls.read(
          (api) =>
            api.builds.readBuildLog({ params: { buildId: id }, query: Args.some("after", after) }),
          showPage,
        ),
).pipe(Command.withDescription("Show build logs (or stream live with --follow)"));

const buildCancel = Command.make("cancel", { id: buildId }, ({ id }) =>
  Calls.sendFollowed((api) => api.builds.cancelBuild({ params: { buildId: id } }), {
    until: "stopped",
    handles: { buildId: id },
    // Its operation is the one that built it: long over, and pruned in time.
    over: (build) => build.finishedAt !== null,
    reread: (api) =>
      Effect.map(api.builds.getBuild({ params: { buildId: id } }), (read) => read.build),
  }).pipe(Effect.flatMap(showCancelled)),
).pipe(Command.withDescription("Cancel a running build and wait for it to stop"));

const showSettings = Render.answer(System.RevisedBuildSettings, (settings) =>
  Render.fields([
    ["cpu", `${settings.cpuMillis} mCPU`],
    ["memory", Bytes.format(settings.memoryBytes)],
    ["disk", Bytes.format(settings.diskBytes)],
    ["timeout", `${settings.timeoutMinutes} minutes`],
    ["revision", String(settings.revision)],
  ]),
);

const settingsGet = Command.make("get", {}, () =>
  Calls.read((api) => api.system.getBuildSettings(), showSettings),
).pipe(Command.withDescription("Show what each build gets (node.read)"));

const mib = (name: string, description: string) =>
  Args.count(name, description).pipe(
    Flag.map((value) => value * Bytes.MiB),
    Flag.optional,
  );

const settingsSet = Command.make(
  "set",
  {
    cpuMillis: Args.count("cpu-millis", "CPU in millicores").pipe(Flag.optional),
    memoryBytes: mib("memory-mib", "Memory in MiB"),
    diskBytes: mib(
      "disk-mib",
      "Disk in MiB for a build's checkout and image, and again for its project's build cache, which keeps about a quarter between builds",
    ),
    timeoutMinutes: Args.count("timeout-minutes", "Time a build may run").pipe(Flag.optional),
    revision: Args.revision,
  },
  ({ revision, ...changed }) =>
    Effect.gen(function* () {
      if (Arr.every(Object.values(changed), Option.isNone)) {
        return yield* usage("pass at least one setting to change");
      }
      const api = yield* Client.connect;
      const current = yield* Calls.call(api.system.getBuildSettings());
      const saved = yield* Calls.call(
        api.system.updateBuildSettings({
          payload: {
            cpuMillis: Option.getOrElse(changed.cpuMillis, () => current.cpuMillis),
            memoryBytes: Option.getOrElse(changed.memoryBytes, () => current.memoryBytes),
            diskBytes: Option.getOrElse(changed.diskBytes, () => current.diskBytes),
            timeoutMinutes: Option.getOrElse(changed.timeoutMinutes, () => current.timeoutMinutes),
            revision: Option.getOrElse(revision, () => current.revision),
          },
        }),
      );
      yield* showSettings(saved);
    }),
).pipe(
  Command.withDescription(
    "Change what each build gets; unset flags keep their value (node.recipes)",
  ),
);

const settings = Command.make("settings").pipe(
  Command.withDescription(
    "Read and change node-wide build limits (node.read, node.recipes to change)",
  ),
  Command.withSubcommands([settingsGet, settingsSet]),
);

const showCleared = Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
  ended === null
    ? `clearing the build cache; ${Calls.startedLine(operationId)}`
    : `cleared the build cache (${operationId})`,
]);

const clearCache = Command.make("clear-cache", {}, () =>
  Calls.sendFollowed((api) => api.system.clearBuildCache()).pipe(Effect.flatMap(showCleared)),
).pipe(
  Command.withDescription(
    "Empty every project's build cache once no build runs. The next builds are slower (node.recipes)",
  ),
);

export const build = Command.make("build").pipe(
  Command.withDescription("Build container images from Git repositories"),
  Command.withSubcommands([
    buildList,
    buildGet,
    buildCreate,
    buildLog,
    buildCancel,
    clearCache,
    settings,
  ]),
);
