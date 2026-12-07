import { Builds as Wire, Ids, System } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { CliExit, EXIT, usage } from "./Exit.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";

export const PollInterval = Context.Reference<Duration.Input>(
  "alloco/cli/api/Builds/PollInterval",
  {
    defaultValue: () => "1 second",
  },
);

const sourceOf = (build: Wire.Build) =>
  `${build.repository}@${build.commit === null ? build.ref : build.commit.slice(0, 7)}`;

const showBuilds = Render.answer(Wire.BuildList, (list) =>
  Render.table(
    ["BUILD", "STATE", "SOURCE", "CREATED"],
    Arr.map(list.builds, (build) => [
      build.id,
      build.state,
      sourceOf(build),
      Render.when(build.createdAt),
    ]),
  ),
);

const imageOf = (build: Wire.Build) => {
  if (build.imageId === null) return "-";
  const size = build.imageBytes === null ? "" : ` (${Bytes.format(build.imageBytes)})`;
  return `${build.imageId}${size}${build.imageAvailable ? "" : ", pruned"}`;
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
    ["state", build.state],
    ["error", Render.orDash(build.error)],
    ["image", imageOf(build)],
    ["operation", build.operationId],
    ["actor", build.actor],
    ["created", Render.when(build.createdAt)],
    ["finished", Render.when(build.finishedAt)],
  ]);

const showBuild = Render.answer(Wire.BuildSnapshot, (snapshot) => buildLines(snapshot.build));
const showCancelled = Render.answer(Wire.Build, buildLines);

const showStarted = Render.answer(Wire.BuildAccepted, ({ operationId, buildId }) => [
  `started ${buildId} (${operationId}); stream logs with: alloco build log ${buildId} --follow`,
]);

const buildId = Args.argument("build", Ids.BuildId, "Build ID (bld_...)");

const buildList = Command.make("list", { project: Args.projectFlag }, ({ project }) =>
  Calls.read((api) => api.builds.listBuilds({ params: { projectId: project } }), showBuilds),
).pipe(Command.withDescription("List builds in a project, newest first"));

const buildGet = Command.make("get", { id: buildId }, ({ id }) =>
  Calls.read((api) => api.builds.getBuild({ params: { buildId: id } }), showBuild),
).pipe(Command.withDescription("Show build details, commit, state, and image"));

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
    approval: Calls.approval,
  },
  ({ project, repository, ref, context, dockerfile, integration, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.builds.createBuild({
        params: { projectId: project },
        headers,
        payload: {
          repository,
          ref,
          ...Args.some("context", context),
          ...Args.some("dockerfile", dockerfile),
          ...Args.some("integrationId", integration),
        },
      }),
    ).pipe(Effect.flatMap(showStarted)),
).pipe(
  Command.withDescription("Build an image from a Git repository Dockerfile (does not deploy)"),
);

const showPage = Render.answer(Wire.BuildLog, (log) => [
  ...Arr.map(log.entries, (entry) => entry.text),
  ...(log.done ? [] : [`(continue with --after ${log.next})`]),
]);

const follow = Effect.fn("Builds.follow")(function* (
  api: Client.V1,
  id: Ids.BuildId,
  after: Option.Option<number>,
) {
  const json = yield* Settings.Json;
  const interval = yield* PollInterval;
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
        yield* Console.error(`== log renumbered for ${id}; replaying from the start`);
      }
      for (const entry of log.entries) yield* printed(Console.log(entry.text), entry.seq);
    }
    yield* Ref.set(next, Option.some(log.next));
    return log;
  });
  const stopped = Effect.flatMap(Ref.get(next), (at) =>
    Console.error(
      `stopped following ${id}${Option.match(at, {
        onNone: () => "",
        onSome: (seq) => `; resume with: alloco build log ${id} --after ${seq}`,
      })}`,
    ),
  );
  return yield* Effect.gen(function* () {
    for (;;) {
      const log = yield* page;
      if (log.done) break;
      if (log.entries.length === 0) yield* Effect.sleep(interval);
    }
    const { build: ended } = yield* Calls.call(api.builds.getBuild({ params: { buildId: id } }));
    if (!json) {
      yield* Console.log(
        `== ${id} ${ended.state}${ended.error === null ? "" : `: ${ended.error}`}`,
      );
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
      Flag.mapEffect(Args.parse(Wire.BuildLogEntry.fields.seq)),
      Flag.optional,
    ),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Stream log output until the build finishes"),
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

const buildCancel = Command.make(
  "cancel",
  { id: buildId, approval: Calls.approval },
  ({ id, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.builds.cancelBuild({ params: { buildId: id }, headers }),
    ).pipe(Effect.flatMap(showCancelled)),
).pipe(Command.withDescription("Cancel a running build"));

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
).pipe(Command.withDescription("Show what each build gets (node admin)"));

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
    approval: Calls.approval,
  },
  ({ revision, approval, ...changed }) =>
    Effect.gen(function* () {
      if (Arr.every(Object.values(changed), Option.isNone)) {
        return yield* usage("pass at least one setting to change");
      }
      const api = yield* Client.connect;
      const current = yield* Calls.call(api.system.getBuildSettings());
      const saved = yield* Calls.sendOn(api, approval, (client, headers) =>
        client.system.updateBuildSettings({
          headers,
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
  Command.withDescription("Change what each build gets; unset flags keep their value (node admin)"),
);

const settings = Command.make("settings").pipe(
  Command.withDescription("Read and change node-wide build limits (node admin)"),
  Command.withSubcommands([settingsGet, settingsSet]),
);

export const build = Command.make("build").pipe(
  Command.withDescription("Build container images from Git repositories"),
  Command.withSubcommands([buildList, buildGet, buildCreate, buildLog, buildCancel, settings]),
);
