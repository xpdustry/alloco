import * as Schema from "effect/Schema";

import * as Builds from "./Builds.ts";
import * as Catalog from "./Catalog.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";

const GitSource = Schema.Struct({
  kind: Schema.Literal("git"),
  repository: Schema.String,
  ref: Schema.String,
  context: Schema.String,
  dockerfile: Schema.String,
  integrationId: Schema.NullOr(Ids.IntegrationId),
});
export type GitSource = typeof GitSource.Type;

const ImageSource = Schema.Struct({ kind: Schema.Literal("image"), image: Schema.String });

const RecipeSource = Schema.Struct({
  kind: Schema.Literal("recipe"),
  recipeRevisionId: Ids.RecipeRevisionId,
});

export const UnitSource = Schema.Union([ImageSource, GitSource, RecipeSource]).annotate({
  identifier: "UnitSource",
  description:
    "Where a server's image comes from: a registry `image`, a `git` repository Alloco builds, or a `recipe`.",
});
export type UnitSource = typeof UnitSource.Type;

export const UnitRelease = Schema.Struct({
  image: Schema.String,
  imageDigest: Schema.String,
  buildId: Schema.NullOr(Ids.BuildId),
  ref: Schema.NullOr(Schema.String).annotate({
    description: "Git ref the image was built from, or `null` for a registry image.",
  }),
  commit: Schema.NullOr(Schema.String),
  deployedAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "UnitRelease", description: "An image put on a server." });
export type UnitRelease = typeof UnitRelease.Type;

export const DeployState = Schema.Literals([
  "waiting",
  "building",
  "deploying",
  "needs_attention",
  "done",
  "failed",
  "cancelled",
]).annotate({
  identifier: "DeployState",
  description:
    "`waiting` means another build is using the node's build slot. `deploying` means the image is ready and the server is switching to it. A `failed` or `cancelled` deploy reports in `error` why it stopped.",
});
export type DeployState = typeof DeployState.Type;

export const UnitDeploy = Schema.Struct({
  operationId: Ids.OperationId,
  state: DeployState,
  undo: Schema.Boolean,
  upToDate: Schema.Boolean.annotate({
    description: "Whether the server already had this image, so that nothing changed.",
  }),
  buildId: Schema.NullOr(Ids.BuildId),
  commit: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  startedAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "UnitDeploy", description: "A deploy of a server." });
export type UnitDeploy = typeof UnitDeploy.Type;

export const UnitSourceView = Schema.Struct({
  source: Schema.NullOr(UnitSource).annotate({
    description: "`null` when the server has no image yet, or its image's build is unknown.",
  }),
  current: Schema.NullOr(UnitRelease),
  running: Schema.NullOr(UnitRelease).annotate({
    description:
      "The image the server still runs when it waits for a restart to `current`. Otherwise `null`.",
  }),
  previous: Schema.NullOr(UnitRelease).annotate({
    description:
      "The image a deploy with `undo` goes back to, or `null` when there is none. An image that never became ready does not take the place of an earlier one.",
  }),
  deploy: Schema.NullOr(UnitDeploy).annotate({ description: "The server's latest deploy." }),
}).annotate({ identifier: "UnitSourceView" });
export type UnitSourceView = typeof UnitSourceView.Type;

export const UnitSourceSnapshot = Schema.Struct({
  cursor: Cursor,
  source: UnitSourceView,
}).annotate({ identifier: "UnitSourceSnapshot" });
export type UnitSourceSnapshot = typeof UnitSourceSnapshot.Type;

export const DeploySource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("image"), image: Catalog.ImageName }),
  Schema.Struct({
    kind: Schema.Literal("git"),
    repository: Schema.optionalKey(Builds.Repository),
    ref: Schema.optionalKey(Builds.BuildRef),
    context: Builds.BuildCreate.fields.context,
    dockerfile: Builds.BuildCreate.fields.dockerfile,
    integrationId: Schema.optionalKey(Schema.NullOr(Ids.IntegrationId)),
    args: Schema.optionalKey(
      Builds.BuildArgInputs.annotate({
        description: "Build arguments to set. Pass `null` to remove one.",
      }),
    ),
  }),
]).annotate({
  identifier: "DeploySource",
  description:
    "New source for the server. It must be of the kind the server already has. Fields left out of a `git` source keep their current value, and so do build arguments that are not named.",
});
export type DeploySource = typeof DeploySource.Type;

export const DeployRequest = Schema.Struct({
  source: Schema.optionalKey(DeploySource),
  undo: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Go back to `previous`: the image before the current one, without those that never became ready. Volumes stay as they are.",
    }),
  ),
})
  .check(
    Schema.makeFilter(({ undo, source }) =>
      undo !== undefined && source !== undefined
        ? "specify either undo or source, not both"
        : undefined,
    ),
  )
  .annotate({
    identifier: "DeployRequest",
    description:
      "An empty request deploys the latest version of the server's source. A server that follows a Git repository is built from its ref. A server on a registry image gets the image its tag names now.",
  });
export type DeployRequest = typeof DeployRequest.Type;

export const DeployResult = Schema.Struct({
  unitId: Ids.UnitId,
  operationId: Ids.OperationId.annotate({
    description:
      "Operation that builds the image if needed, puts it on the server and restarts a server that should be running. It changes nothing when the registry image did not change.",
  }),
  buildId: Schema.NullOr(Ids.BuildId),
}).annotate({ identifier: "DeployResult" });
export type DeployResult = typeof DeployResult.Type;
