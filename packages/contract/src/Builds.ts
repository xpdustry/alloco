/**
 * Wire schemas for building Docker images from Git repositories with rootless BuildKit.
 * Builds never deploy automatically; a unit uses a built image only when created or updated with its `buildId`.
 */
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";

/** Local image repository for built images; units reference them only by `buildId`. */
export const BUILT_IMAGE_REPOSITORY = "alloco.local/build";

/** Returns the local image reference produced by a build. */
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
    "An `https://` clone URL without credentials, query or fragment. A private one names a `git` integration whose address it lies under.",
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
    "One branch or tag as Git names it (`main`, `v1.2.0+build.1`, `refs/tags/v1.2.0`), or a full commit id (40 or 64 lowercase hex digits). A name must match exactly one branch or tag. Refspecs, patterns and abbreviated ids are refused.",
});

export const BuildCreate = Schema.Struct({
  repository: Repository,
  ref: BuildRef,
  context: Schema.optionalKey(
    RepoPath(0).annotate({
      description:
        "The directory the Dockerfile builds from; `.` when left out. Only `.` includes the checkout's `.git`, with its history and tags: a build that runs `git describe` from a subdirectory sets `.` here and its Dockerfile's path in `dockerfile`.",
    }),
  ),
  dockerfile: Schema.optionalKey(
    RepoPath(1).annotate({ description: "Relative to `context`; `Dockerfile` when left out." }),
  ),
  integrationId: Schema.optionalKey(Ids.IntegrationId),
}).annotate({
  identifier: "BuildCreate",
  description:
    "One build, one at a time per node. Build arguments, targets, secrets and private base images are not taken.",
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
    "`needs_attention`: its operation waits on a person, as any operation does; the others follow it.",
});
export type BuildState = typeof BuildState.Type;

export const Build = Schema.Struct({
  id: Ids.BuildId,
  projectId: Ids.ProjectId,
  repository: Repository,
  ref: Schema.String,
  context: Schema.String,
  dockerfile: Schema.String,
  integrationId: Schema.NullOr(Ids.IntegrationId),
  commit: Schema.NullOr(Schema.String).annotate({
    description: "The commit `ref` resolved to, once fetched.",
  }),
  imageId: Schema.NullOr(Schema.String),
  imageBytes: Schema.NullOr(Count),
  imageAvailable: Schema.Boolean.annotate({
    description: "The image is still on the node: a server can run it.",
  }),
  state: BuildState,
  error: Schema.NullOr(Schema.String),
  operationId: Ids.OperationId,
  actor: Actor,
  createdAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "Build",
  description: "Belongs to its project; kept for History after its image is pruned.",
});
export type Build = typeof Build.Type;

export const BuildList = Schema.Struct({
  cursor: Cursor,
  builds: Schema.Array(Build),
}).annotate({ identifier: "BuildList", description: "Newest first." });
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
  description: "Accepted build: tracks both the created build and its backing operation.",
});
export type BuildAccepted = typeof BuildAccepted.Type;

export const BuildLogEntry = Schema.Struct({ seq: Count, text: Schema.String }).annotate({
  identifier: "BuildLogEntry",
});

/**
 * Numbering epoch for build log `seq` values. Lines are numbered in memory while a build runs
 * and from the journal after eviction or restart, so `seq` values are only comparable within one epoch.
 */
export const BuildLogEpoch = Schema.String.check(Schema.isMaxLength(64)).annotate({
  identifier: "BuildLogEpoch",
  description:
    "The numbering `seq` and `next` belong to. Pass it back as `epoch` with `after`: when the numbering changed meanwhile, the page starts over from the first line, with `reset`.",
});

export const BuildLog = Schema.Struct({
  entries: Schema.Array(BuildLogEntry),
  next: Count.annotate({ description: "Pass as `after` to read on from here." }),
  done: Schema.Boolean.annotate({ description: "The build finished: nothing follows." }),
  epoch: BuildLogEpoch,
  reset: Schema.Boolean.annotate({
    description:
      "The `epoch` passed is not this one, so `after` was ignored: this page starts over from the first line. Drop the lines read before.",
  }),
}).annotate({
  identifier: "BuildLog",
  description: "The build's output lines after `after`, oldest first.",
});
export type BuildLog = typeof BuildLog.Type;
