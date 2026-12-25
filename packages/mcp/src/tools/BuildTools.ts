import { Builds, Ids, Runtime } from "@alloco/contract";
import { Tool, Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  BUILD_PAGE,
  BuildId,
  CREATES,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  ProjectId,
  READS,
  REMOVES,
  RawParams,
  type V1,
  WAITS,
  awaitable,
  awaited,
  call,
  fitting,
  limitUpTo,
  plain,
  started,
  tool,
} from "./ToolHelpers.ts";

const BuildParams = { buildId: BuildId };

export const definitions = [
  tool("alloco_build_create", CREATES, {
    description: `Build an image from a Git repository Dockerfile using rootless BuildKit. Returns \`operationId\` and \`buildId\`; stream output with alloco_build_log, then deploy with alloco_unit_create or alloco_unit_edit (\`process.buildId\`). \`args\` are Dockerfile \`ARG\`s, or with \`secret\` BuildKit secrets (\`RUN --mount=type=secret,id=NAME\`) never shown again; to rebuild, name the earlier build in \`argsFrom\` to keep its arguments, secret ones included. ${WAITS}`,
    parameters: awaitable({ projectId: ProjectId, ...Builds.BuildCreate.fields }),
    success: started(Builds.BuildAccepted),
  }).annotate(Tool.OpenWorld, true),
  tool("alloco_builds_list", READS, {
    description: `List a project's builds, newest first: source, commit, state and whether the image is still available. Returns the newest \`limit\` (default ${BUILD_PAGE}); pass \`nextBefore\` as \`before\` to read older ones.`,
    parameters: Schema.Struct({
      projectId: ProjectId,
      before: Schema.optionalKey(
        Ids.BuildId.annotate({ description: "Pagination cursor from nextBefore (bld_...)." }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "builds"),
      deployable: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Only successful builds whose image is still on the node.",
        }),
      ),
    }),
    success: Builds.BuildList,
  }),
  tool("alloco_build_get", READS, {
    description:
      "Get a build's source, resolved commit, state, error, and image. Deploy it with alloco_unit_create or alloco_unit_edit once `imageAvailable` is true.",
    parameters: Schema.Struct(BuildParams),
    success: Builds.Build,
  }),
  tool("alloco_build_log", READS, {
    description: `Read build log lines after \`after\` (oldest first, at most ${MAX_LOG_LINES} lines or ${MAX_TEXT_CHARS} characters); pass \`next\` and \`epoch\` to poll. If \`reset\` is true, output restarts from line 1; when \`done\` is true, check final status with alloco_build_get.`,
    parameters: Schema.Struct({
      ...BuildParams,
      after: Schema.optionalKey(
        Builds.BuildLogEntry.fields.seq.annotate({ description: "Return lines after this seq." }),
      ),
      epoch: Schema.optionalKey(
        Builds.BuildLogEpoch.annotate({
          description: "Log epoch from previous response to detect log resets.",
        }),
      ),
      ...RawParams,
    }),
    success: Builds.BuildLog,
  }),
  tool("alloco_build_cancel", REMOVES, {
    description: `Cancel a queued or running build. Returns the build. ${WAITS}`,
    parameters: awaitable(BuildParams),
    success: started(Builds.Build),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);
type Params<N extends keyof typeof toolkit.tools> = Tool.Parameters<(typeof toolkit.tools)[N]>;

const buildLogOf = Effect.fn("Handlers.buildLogOf")(function* (
  api: V1,
  { buildId, raw, ...query }: Params<"alloco_build_log">,
) {
  const read = yield* api.builds.readBuildLog({ params: { buildId }, query });
  const text = plain(raw);
  const log = {
    ...read,
    entries: Arr.map(read.entries, (entry) => ({ ...entry, text: text(entry.text) })),
  };
  const kept = Math.min(fitting(Arr.map(log.entries, (entry) => entry.text)), MAX_LOG_LINES);
  const last = log.entries[kept - 1];
  return kept === log.entries.length || last === undefined
    ? log
    : { ...log, entries: Arr.take(log.entries, kept), next: last.seq, done: false };
});

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_build_create: ({ projectId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.builds.createBuild({ params: { projectId }, payload })),
    alloco_builds_list: ({ projectId, limit, deployable, ...query }) =>
      call(
        api.builds.listBuilds({
          params: { projectId },
          query: {
            ...(deployable === true ? { deployable } : {}),
            ...query,
            limit: limit ?? BUILD_PAGE,
          },
        }),
      ),
    alloco_build_get: ({ buildId }) =>
      call(Effect.map(api.builds.getBuild({ params: { buildId } }), (snapshot) => snapshot.build)),
    alloco_build_log: (params) => call(buildLogOf(api, params)),
    alloco_build_cancel: ({ buildId, waitMs }) =>
      awaited(api, waitMs, api.builds.cancelBuild({ params: { buildId } }), {
        reread: () =>
          Effect.map(api.builds.getBuild({ params: { buildId } }), (read) => read.build),
        stops: true,
      }),
  });
