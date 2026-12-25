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
    "`https://` Git clone URL without embedded credentials, query string, or fragment. Private repositories require a `git` integration whose URL prefix matches.",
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
  description:
    "Git branch or tag name (`main`, `v1.2.0+build.1`, `refs/tags/v1.2.0`), or a full commit SHA (40 or 64 lowercase hex characters). Ambiguous names, refspecs, wildcards, and abbreviated SHAs are rejected.",
});

export const MAX_BUILD_ARGS = 32;
export const MAX_BUILD_ARG_BYTES = 4096;

const utf8 = new TextEncoder();

export const BuildArgName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
).annotate({
  identifier: "BuildArgName",
  description: "Dockerfile `ARG` name, or secret `id` for `RUN --mount=type=secret`.",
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
  description: `Up to ${MAX_BUILD_ARG_BYTES} UTF-8 bytes without NUL characters.`,
});

export const BuildArgInput = Schema.Struct({
  value: BuildArgValue,
  secret: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "BuildArgInput",
  description:
    "Build argument definition. Plain arguments are passed as `--build-arg`, stored in image history, and visible on the build record. Secret arguments are mounted at `/run/secrets/NAME` only for `RUN --mount=type=secret,id=NAME` steps, never returned again, and masked line-by-line in build logs. Alloco does not remove secrets that a build step copies into the image.",
});
export type BuildArgInput = typeof BuildArgInput.Type;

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
    description: `Up to ${MAX_BUILD_ARGS} build arguments keyed by \`BuildArgName\` (\`^[A-Za-z_][A-Za-z0-9_]*$\`). Pass \`null\` to remove an argument inherited from \`argsFrom\`.`,
  });
export type BuildArgInputs = typeof BuildArgInputs.Type;

export const BuildCreate = Schema.Struct({
  repository: Repository,
  ref: BuildRef,
  context: Schema.optionalKey(
    RepoPath(0).annotate({
      description:
        "Build context directory relative to the repository root. Defaults to `.`. Only `.` includes `.git` metadata; if a subdirectory build needs `git describe`, set `context` to `.` and point `dockerfile` to the subdirectory Dockerfile.",
    }),
  ),
  dockerfile: Schema.optionalKey(
    RepoPath(1).annotate({
      description: "Dockerfile path relative to `context`. Defaults to `Dockerfile`.",
    }),
  ),
  integrationId: Schema.optionalKey(Ids.IntegrationId),
  args: Schema.optionalKey(BuildArgInputs),
  argsFrom: Schema.optionalKey(
    Ids.BuildId.annotate({
      description:
        "Previous build ID in the same project to copy arguments from (including secrets). Entries in `args` override or remove inherited values.",
    }),
  ),
}).annotate({
  identifier: "BuildCreate",
  description:
    "Starts a Git image build. Only one build runs at a time per node. Base images are pulled using the organisation's configured registry credentials. Custom build targets and platforms are not supported.",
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
  description:
    "Build lifecycle state. `needs_attention` means the backing operation is paused waiting for operator recovery.",
});
export type BuildState = typeof BuildState.Type;

export const BuildArg = Schema.Struct({
  value: Schema.NullOr(Schema.String).annotate({
    description: "Argument value, or `null` for secrets.",
  }),
  secret: Schema.Boolean,
}).annotate({ identifier: "BuildArg" });
export type BuildArg = typeof BuildArg.Type;

export const Build = Schema.Struct({
  id: Ids.BuildId,
  projectId: Ids.ProjectId,
  repository: Repository,
  ref: Schema.String,
  context: Schema.String,
  dockerfile: Schema.String,
  integrationId: Schema.NullOr(Ids.IntegrationId),
  args: Schema.Record(BuildArgName, BuildArg).annotate({
    description: "Build arguments used for this build. Secret values are always `null`.",
  }),
  commit: Schema.NullOr(Schema.String).annotate({
    description: "Resolved Git commit SHA once fetched.",
  }),
  imageId: Schema.NullOr(Schema.String),
  imageBytes: Schema.NullOr(Count),
  imageAvailable: Schema.Boolean.annotate({
    description: "True while the built image is still present on the node and deployable.",
  }),
  state: BuildState,
  error: Schema.NullOr(Schema.String),
  operationId: Ids.OperationId,
  actor: Actor,
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Build",
  description:
    "Project-scoped image build record. Retained for history even after its image is pruned.",
});
export type Build = typeof Build.Type;

export const BuildList = Schema.Struct({
  cursor: Cursor,
  builds: Schema.Array(Build),
  nextBefore: Schema.NullOr(Ids.BuildId),
}).annotate({
  identifier: "BuildList",
  description:
    "Builds ordered newest first. Pass `nextBefore` as `before` to fetch older builds; `null` means there are no more.",
});
export type BuildList = typeof BuildList.Type;

export const BuildSnapshot = Schema.Struct({ cursor: Cursor, build: Build }).annotate({
  identifier: "BuildSnapshot",
});
export type BuildSnapshot = typeof BuildSnapshot.Type;

export const BuildAccepted = Schema.Struct({
  operationId: Ids.OperationId,
  buildId: Ids.BuildId,
}).annotate({
  identifier: "BuildAccepted",
  description: "Accepted build referencing both the build record and its backing operation.",
});
export type BuildAccepted = typeof BuildAccepted.Type;

export const BuildLogEntry = Schema.Struct({ seq: Count, text: Schema.String }).annotate({
  identifier: "BuildLogEntry",
});

export const BuildLogEpoch = Schema.String.check(Schema.isMaxLength(64)).annotate({
  identifier: "BuildLogEpoch",
  description:
    "Sequence numbering epoch for `seq` and `next`. Send it back as `epoch` when polling with `after`; if the epoch changed, the response resets from line 1 and sets `reset: true`.",
});

export const BuildLog = Schema.Struct({
  entries: Schema.Array(BuildLogEntry),
  next: Count.annotate({ description: "Pass as `after` to fetch subsequent lines." }),
  done: Schema.Boolean.annotate({
    description: "True once the build has finished and no more lines will arrive.",
  }),
  epoch: BuildLogEpoch,
  reset: Schema.Boolean.annotate({
    description:
      "True when the requested `epoch` did not match the current epoch, so `after` was ignored and output restarts from line 1. Discard previously buffered lines.",
  }),
}).annotate({
  identifier: "BuildLog",
  description: "Build output lines after `after`, ordered oldest first.",
});
export type BuildLog = typeof BuildLog.Type;
