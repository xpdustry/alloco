/**
 * Decodes release `manifest.json` files for `alloco install --manifest`, `alloco update run --manifest`
 * and the node's release check; only `images.alloco` is required.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { compareVersions } from "./ReleaseVersion.ts";

const OptionalImage = Schema.NonEmptyString.pipe(Schema.NullOr, Schema.optional);

const Manifest = Schema.Struct({
  version: Schema.NonEmptyString,
  images: Schema.Struct({
    alloco: Schema.NonEmptyString,
    gateway: OptionalImage,
    builder: OptionalImage,
  }),
  /**
   * The oldest alloco whose updater may put this release on a node, and the format of the update
   * records this release writes. An older one leaves it to the `alloco` of this release.
   */
  updater: Schema.Struct({ oldest: Schema.NonEmptyString, format: Schema.Int }).pipe(
    Schema.optionalKey,
  ),
});
export type Manifest = typeof Manifest.Type;

const ManifestJson = Schema.fromJsonString(Manifest);
const decode = Schema.decodeUnknownEffect(ManifestJson);

export const parse = (text: string) => decode(text);

export const encode = Schema.encodeEffect(ManifestJson);

class ManifestUnreadable extends Schema.TaggedError<ManifestUnreadable>()("ManifestUnreadable", {
  file: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.file} is not a release manifest: ${this.detail}`;
  }
}

export const read = Effect.fn("Manifest.read")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => ManifestUnreadable.make({ file, detail: "cannot read it" })));
  return yield* decode(text).pipe(
    Effect.mapError(() =>
      ManifestUnreadable.make({
        file,
        detail: 'it needs a "version" and an "images.alloco", each a non-empty string',
      }),
    ),
  );
});

/** Whether the updater of alloco `version` is too old to put the release of `updater` on a node. */
export const isTooOld = (updater: Manifest["updater"], version: string) =>
  updater !== undefined && (compareVersions(version, updater.oldest) ?? 0) < 0;

export const imageOf = (image: string | null | undefined) => image ?? undefined;
