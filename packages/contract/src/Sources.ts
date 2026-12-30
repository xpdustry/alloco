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

const DockerfileSource = Schema.Struct({
  kind: Schema.Literal("dockerfile"),
  dockerfileContent: Schema.String,
});
export type DockerfileSource = typeof DockerfileSource.Type;

const RecipeSource = Schema.Struct({
  kind: Schema.Literal("recipe"),
  recipeRevisionId: Ids.RecipeRevisionId,
});

export const UnitSource = Schema.Union([
  ImageSource,
  GitSource,
  DockerfileSource,
  RecipeSource,
]).annotate({
  identifier: "UnitSource",
});
export type UnitSource = typeof UnitSource.Type;

export const UnitRelease = Schema.Struct({
  image: Schema.String,
  imageDigest: Schema.String,
  buildId: Schema.NullOr(Ids.BuildId),
  ref: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  deployedAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "UnitRelease" });
export type UnitRelease = typeof UnitRelease.Type;

export const DeployState = Schema.Literals([
  "waiting",
  "building",
  "deploying",
  "watching",
  "needs_attention",
  "done",
  "failed",
  "cancelled",
]).annotate({
  identifier: "DeployState",
  description:
    "`waiting`: build slot busy. `deploying`: switching server to built image. `watching`: the new image must become ready and stay so.",
});

export const UnitDeploy = Schema.Struct({
  operationId: Ids.OperationId,
  state: DeployState,
  undo: Schema.Boolean,
  upToDate: Schema.Boolean.annotate({
    description: "True when the server already ran this image.",
  }),
  buildId: Schema.NullOr(Ids.BuildId),
  commit: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  startedAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({ identifier: "UnitDeploy" });
export type UnitDeploy = typeof UnitDeploy.Type;

export const UnitSourceView = Schema.Struct({
  source: Schema.NullOr(UnitSource),
  current: Schema.NullOr(UnitRelease),
  running: Schema.NullOr(UnitRelease).annotate({
    description: "Running image while waiting to restart to `current`, else `null`.",
  }),
  previous: Schema.NullOr(UnitRelease).annotate({
    description: "Target for `undo`, skipping images that never became ready; else `null`.",
  }),
  deploy: Schema.NullOr(UnitDeploy),
}).annotate({ identifier: "UnitSourceView" });
export type UnitSourceView = typeof UnitSourceView.Type;

export const UnitSourceSnapshot = Schema.Struct({
  cursor: Cursor,
  source: UnitSourceView,
}).annotate({ identifier: "UnitSourceSnapshot" });
export type UnitSourceSnapshot = typeof UnitSourceSnapshot.Type;

const args = Schema.optionalKey(
  Builds.BuildArgInputs.annotate({
    description: "Build args to set; `null` removes one.",
  }),
);

export const DeploySource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("image"), image: Catalog.ImageName }),
  Schema.Struct({
    kind: Schema.Literal("git"),
    repository: Schema.optionalKey(Builds.Repository),
    ref: Schema.optionalKey(Builds.BuildRef),
    context: Builds.BuildCreate.fields.context,
    dockerfile: Builds.BuildCreate.fields.dockerfile,
    integrationId: Schema.optionalKey(Schema.NullOr(Ids.IntegrationId)),
    args,
  }),
  Schema.Struct({
    kind: Schema.Literal("dockerfile"),
    dockerfileContent: Schema.optionalKey(Builds.DockerfileContent),
    args,
  }),
]).annotate({
  identifier: "DeploySource",
  description:
    "Another `kind` than the server has switches its source. Omitted fields and args stay, and args also stay between `git` and `dockerfile`.",
});
export type DeploySource = typeof DeploySource.Type;

export const DeployRequest = Schema.Struct({
  source: Schema.optionalKey(DeploySource),
  undo: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "Roll back to `previous`. Volumes stay.",
    }),
  ),
  rollback: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "`false` leaves a failed deploy in place on a server that rolls back, such as when the previous image cannot read the new one's data.",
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
      "Empty request deploys latest Git ref or registry tag, or builds the Dockerfile again.",
  });
export type DeployRequest = typeof DeployRequest.Type;

export const DeployResult = Schema.Struct({
  unitId: Ids.UnitId,
  operationId: Ids.OperationId,
  buildId: Schema.NullOr(Ids.BuildId),
}).annotate({ identifier: "DeployResult" });
export type DeployResult = typeof DeployResult.Type;
