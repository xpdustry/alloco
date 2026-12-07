import * as Schema from "effect/Schema";

/** Referenced build cannot be deployed (wrong project, not succeeded, or image pruned). */
export class BuildNotDeployable extends Schema.TaggedError<BuildNotDeployable>()(
  "BuildNotDeployable",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
