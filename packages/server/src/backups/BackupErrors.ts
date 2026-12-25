import * as Schema from "effect/Schema";

/** An upload is larger than the volume (or any upload) may take; nothing of it was kept. */
export class UploadTooLarge extends Schema.TaggedError<UploadTooLarge>()("UploadTooLarge", {
  limitBytes: Schema.Int,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
