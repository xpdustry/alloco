import * as Schema from "effect/Schema";

/** Exported build archive did not match expected size or failed validation. */
export class BuildImageInvalid extends Schema.TaggedError<BuildImageInvalid>()(
  "BuildImageInvalid",
  { detail: Schema.String },
) {
  override get message() {
    return `The built image was refused: ${this.detail}`;
  }
}

/** Referenced build cannot be deployed (wrong project, not succeeded, or image pruned). */
export class BuildNotDeployable extends Schema.TaggedError<BuildNotDeployable>()(
  "BuildNotDeployable",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
