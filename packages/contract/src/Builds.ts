import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";

export const BUILT_IMAGE_REPOSITORY = "alloco.local/build";

export const builtImage = (build: Ids.BuildId) => `${BUILT_IMAGE_REPOSITORY}:${build}`;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * Relative path inside a Git checkout. Rejects `..` traversal and all control characters
 * (`.` in regexes stops at line breaks, so the check explicitly spans newlines).
 */
const RepoPath = (minLength: number) =>
  Schema.String.check(
    Schema.isMinLength(minLength),
    Schema.isMaxLength(255),
    Schema.isPattern(/^(?!\/)(?![\s\S]*\.\.)[^\p{Cc}]*$/u),
  );

export const Repository = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/u),
).annotate({
  identifier: "Repository",
  description:
    "`https://` Git URL without credentials, query or fragment. Private repos need a matching `git` integration.",
});

/**
 * Git branch, tag, or full commit ID following `git check-ref-format`, minus refspec
 * metacharacters (`:`, `*`, `^`, `~`, `?`, `[`, leading `+`) and leading `-` so a fetch
 * can request only a single ref.
 */
export const BuildRef = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(
    /^(?![-+.])(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)))(?!.*[/.]$)(?!@$)(?!.*[~^:?*[\\])[^\p{Cc} ]+$/u,
  ),
).annotate({
  identifier: "BuildRef",
  description: "Branch, tag, or full 40/64-char lowercase commit SHA.",
});

export const MAX_DOCKERFILE_BYTES = 64 * 1024;
export const MAX_BUILD_ARGS = 32;
export const MAX_BUILD_ARG_BYTES = 4096;

const utf8 = new TextEncoder();

export const DockerfileContent = Schema.String.check(
  Schema.isPattern(/^[^\0]*$/u),
  Schema.isPattern(/\S/u),
  Schema.makeFilter((content: string) =>
    utf8.encode(content).length <= MAX_DOCKERFILE_BYTES
      ? undefined
      : `at most ${MAX_DOCKERFILE_BYTES} bytes`,
  ),
).annotate({
  identifier: "DockerfileContent",
  description:
    "The whole Dockerfile, up to 64 KiB. It builds without other files: use `ADD <url>` or a heredoc instead of `COPY` from the context.",
});

export const BuildArgName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
).annotate({
  identifier: "BuildArgName",
  description: "Dockerfile `ARG` name or secret `id`.",
});

export const BuildArgValue = Schema.String.check(
  Schema.isPattern(/^[^\0]*$/u),
  Schema.makeFilter((value: string) =>
    utf8.encode(value).length <= MAX_BUILD_ARG_BYTES
      ? undefined
      : `at most ${MAX_BUILD_ARG_BYTES} bytes`,
  ),
).annotate({
  identifier: "BuildArgValue",
  description: `Up to ${MAX_BUILD_ARG_BYTES} UTF-8 bytes without NUL.`,
});

export const BuildArgInput = Schema.Struct({
  value: BuildArgValue,
  secret: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "BuildArgInput",
  description:
    "Plain args pass as `--build-arg` (stored in image history). Secret args mount at `/run/secrets/NAME` for `RUN --mount=type=secret,id=NAME`, are never returned, and are masked in logs (secrets copied into the image are not stripped).",
});

const isArgName = Schema.is(BuildArgName);

// Effect Schema.Record silently drops keys failing its key schema instead of rejecting them.
const argsIssue = (args: object) => {
  const names = Object.keys(args);
  if (!names.every(isArgName))
    return "argument names must use letters, digits, and _, and cannot start with a digit";
  return names.length <= MAX_BUILD_ARGS ? undefined : `at most ${MAX_BUILD_ARGS} arguments`;
};

export const BuildArgInputs = Schema.Record(Schema.String, Schema.NullOr(BuildArgInput))
  .check(Schema.makeFilter(argsIssue))
  .annotate({
    identifier: "BuildArgInputs",
    description: `Up to ${MAX_BUILD_ARGS} args. Pass \`null\` to drop an arg from \`argsFrom\`.`,
  });

export const BuildCreate = Schema.Struct({
  repository: Repository,
  ref: BuildRef,
  context: Schema.optionalKey(
    RepoPath(0).annotate({
      description: "Context directory relative to repo root (default `.`). Only `.` keeps `.git`.",
    }),
  ),
  dockerfile: Schema.optionalKey(
    RepoPath(1).annotate({
      description: "Dockerfile path relative to `context` (default `Dockerfile`).",
    }),
  ),
  integrationId: Schema.optionalKey(Ids.IntegrationId),
  args: Schema.optionalKey(BuildArgInputs),
  argsFrom: Schema.optionalKey(
    Ids.BuildId.annotate({
      description: "Copy args (including secrets) from a prior project build; `args` overrides.",
    }),
  ),
}).annotate({
  identifier: "BuildCreate",
  description: "Starts a Git build (one per node at a time). Custom targets/platforms unsupported.",
});
export type BuildCreate = typeof BuildCreate.Type;

export const BuildState = Schema.Literals([
  "running",
  "needs_attention",
  "succeeded",
  "failed",
  "cancelled",
]).annotate({
  identifier: "BuildState",
  description: "`needs_attention` waits for operator recovery.",
});
export type BuildState = typeof BuildState.Type;

export const BuildArg = Schema.Struct({
  value: Schema.NullOr(Schema.String).annotate({
    description: "`null` for secrets.",
  }),
  secret: Schema.Boolean,
}).annotate({ identifier: "BuildArg" });

export const Build = Schema.Struct({
  id: Ids.BuildId,
  projectId: Ids.ProjectId,
  repository: Schema.NullOr(Repository).annotate({
    description: "`null` when built from `dockerfileContent`.",
  }),
  ref: Schema.NullOr(Schema.String),
  dockerfileContent: Schema.NullOr(Schema.String).annotate({
    description: "The Dockerfile of a build without a repository, else `null`.",
  }),
  context: Schema.String,
  dockerfile: Schema.String,
  integrationId: Schema.NullOr(Ids.IntegrationId),
  args: Schema.Record(BuildArgName, BuildArg),
  commit: Schema.NullOr(Schema.String),
  imageId: Schema.NullOr(Schema.String),
  imageBytes: Schema.NullOr(Count),
  imageAvailable: Schema.Boolean.annotate({
    description: "True while the built image is still on the node.",
  }),
  state: BuildState,
  error: Schema.NullOr(Schema.String),
  operationId: Ids.OperationId,
  actor: Actor,
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Build",
});
export type Build = typeof Build.Type;

export const BuildList = Schema.Struct({
  cursor: Cursor,
  builds: Schema.Array(Build),
  nextBefore: Schema.NullOr(Ids.BuildId),
}).annotate({
  identifier: "BuildList",
  description: "Newest first. Pass `nextBefore` as `before` for older builds.",
});
export type BuildList = typeof BuildList.Type;

export const BuildSnapshot = Schema.Struct({ cursor: Cursor, build: Build }).annotate({
  identifier: "BuildSnapshot",
});

export const BuildAccepted = Schema.Struct({
  operationId: Ids.OperationId,
  buildId: Ids.BuildId,
}).annotate({
  identifier: "BuildAccepted",
});
export type BuildAccepted = typeof BuildAccepted.Type;

export const BuildLogEntry = Schema.Struct({ seq: Count, text: Schema.String }).annotate({
  identifier: "BuildLogEntry",
});

export const BuildLogEpoch = Schema.String.check(Schema.isMaxLength(64)).annotate({
  identifier: "BuildLogEpoch",
  description:
    "Pass back as `epoch` with `after`; mismatch restarts from line 1 with `reset: true`.",
});

export const BuildLog = Schema.Struct({
  entries: Schema.Array(BuildLogEntry),
  next: Count.annotate({ description: "Pass as `after` for next lines." }),
  done: Schema.Boolean,
  epoch: BuildLogEpoch,
  reset: Schema.Boolean.annotate({
    description: "True when `epoch` changed and output restarted from line 1.",
  }),
}).annotate({
  identifier: "BuildLog",
  description: "Oldest first.",
});
export type BuildLog = typeof BuildLog.Type;
