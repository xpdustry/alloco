/**
 * Reads the release feed: the `manifest.json` a release publishes, fetched only from the URL the
 * node was configured with (never one a request names), over HTTPS, bounded in size and time, and
 * accepted only when every image in it is pinned by digest.
 */
import { KiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Schema from "effect/Schema";

import { parseVersion } from "./ReleaseVersion.ts";
import { UpdaterUnavailable } from "./SystemErrors.ts";

export const DEFAULT_MANIFEST_URL =
  "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";

const OptionalImage = Schema.NonEmptyString.pipe(Schema.NullOr, Schema.optional);

/** A release's `manifest.json`; only `images.alloco` is required. */
const Manifest = Schema.Struct({
  version: Schema.NonEmptyString,
  images: Schema.Struct({
    alloco: Schema.NonEmptyString,
    gateway: OptionalImage,
    builder: OptionalImage,
  }),
});
export type Manifest = typeof Manifest.Type;

const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeUnknownEffect(ManifestJson);

export const encodeManifest = Schema.encodeEffect(ManifestJson);

class ManifestUnreadable extends Schema.TaggedError<ManifestUnreadable>()("ManifestUnreadable", {
  file: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.file} is not a release manifest: ${this.detail}`;
  }
}

/** The manifest a person names, for `alloco install` and `alloco update node`. */
export const readManifest = Effect.fn("Releases.readManifest")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => ManifestUnreadable.make({ file, detail: "cannot read it" })));
  return yield* decodeManifest(text).pipe(
    Effect.mapError(() =>
      ManifestUnreadable.make({
        file,
        detail: 'it needs a "version" and an "images.alloco", each a non-empty string',
      }),
    ),
  );
});

const MAX_BYTES = 64 * KiB;
const TIMEOUT = Duration.seconds(10);
/** GitHub's `releases/latest/download` answers with two redirects before the asset itself. */
const MAX_REDIRECTS = 5;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PINNED = /^[\w./:-]+@(sha256:[0-9a-f]{64})$/u;

const unavailable = (detail: string) => UpdaterUnavailable.make({ detail });

/** Plain `http:` only reaches loopback (a local mirror under test); anything else must be HTTPS. */
const urlProblem = (url: URL): string | undefined => {
  if (url.username !== "" || url.password !== "") return "the release feed URL holds credentials";
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return undefined;
  return `the release feed must be served over HTTPS, not ${url.protocol}//${url.host}`;
};

/** The digest an image reference is pinned by, or `undefined` when it is not. */
const digestOf = (image: string) => PINNED.exec(image)?.[1];

const fetchText = Effect.fn("Releases.fetchText")(function* (url: URL) {
  const http = yield* HttpClient.HttpClient;
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const problem = urlProblem(at);
    if (problem !== undefined) return yield* unavailable(problem);
    const response = yield* http
      .execute(HttpClientRequest.get(at.href).pipe(HttpClientRequest.acceptJson))
      .pipe(Effect.mapError(() => unavailable(`the release feed at ${at.host} does not answer`)));
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers["location"];
      if (location === undefined || !URL.canParse(location, at.href)) {
        return yield* unavailable(`the release feed at ${at.host} redirects nowhere`);
      }
      at = new URL(location, at);
      continue;
    }
    if (response.status !== 200) {
      return yield* unavailable(`the release feed at ${at.host} answered ${response.status}`);
    }
    const length = Number(response.headers["content-length"] ?? "0");
    if (length > MAX_BYTES) {
      return yield* unavailable(`the release manifest is over ${MAX_BYTES / KiB} KiB`);
    }
    return yield* readText(response, MAX_BYTES).pipe(
      Effect.mapError((error) =>
        unavailable(
          error._tag === "BodyTooLarge"
            ? `the release manifest is over ${MAX_BYTES / KiB} KiB`
            : "the release feed dropped the connection",
        ),
      ),
    );
  }
  return yield* unavailable(`the release feed redirected more than ${MAX_REDIRECTS} times`);
});

/** The image of `manifest` that is not pinned by `@sha256:` digest, said as a reason to refuse it. */
export const unpinned = ({ images }: Manifest): string | undefined => {
  for (const [name, image] of Object.entries(images)) {
    if (typeof image === "string" && digestOf(image) === undefined) {
      return `its ${name} image ${image} is not pinned by digest (@sha256:...)`;
    }
  }
  return undefined;
};

/** What an updater needs of a release that `pinnedProblem` found nothing wrong with. */
export const targetOf = ({ version, images }: Manifest) => ({
  image: images.alloco,
  version,
  digest: digestOf(images.alloco) ?? "",
  gatewayImage: images.gateway ?? undefined,
  builderImage: images.builder ?? undefined,
});

export interface Release {
  readonly manifest: Manifest;
  /** Digest `images.alloco` is pinned by. */
  readonly digest: string;
}

/** Fetches and validates the manifest at `url`, the node's configured release feed. */
export const fetchLatest = Effect.fn("Releases.fetchLatest")(
  function* (url: string) {
    if (!URL.canParse(url)) return yield* unavailable("the release feed URL is not a URL");
    const text = yield* fetchText(new URL(url));
    const manifest = yield* decodeManifest(text).pipe(
      Effect.mapError(() =>
        unavailable('the release feed did not answer a manifest with a "version" and "images"'),
      ),
    );
    const version = parseVersion(manifest.version);
    const problem =
      version === undefined || version.dev
        ? `its version ${manifest.version} is not a CalVer release`
        : unpinned(manifest);
    if (problem !== undefined)
      return yield* unavailable(`the latest release is refused: ${problem}`);
    const digest = digestOf(manifest.images.alloco) ?? "";
    const release: Release = { manifest, digest };
    return release;
  },
  Effect.scoped,
  (effect) =>
    Effect.timeoutOrElse(effect, {
      duration: TIMEOUT,
      orElse: () =>
        Effect.fail(
          unavailable(`the release feed did not answer within ${Duration.format(TIMEOUT)}`),
        ),
    }),
);

/** A development build precedes the corresponding release. */
export const compareVersions = (left: string, right: string): number | undefined => {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === undefined || b === undefined) return undefined;
  return a.year - b.year || a.month - b.month || a.build - b.build || Number(b.dev) - Number(a.dev);
};

/**
 * Whether `release` offers nothing to update to: it is older than the running version, or the
 * same version and the same image (a rebuilt release of the same version is still offered).
 */
export const isUpToDate = (
  release: Release,
  running: { readonly version: string; readonly digest: string | undefined },
) => {
  const order =
    compareVersions(release.manifest.version, running.version) ??
    (release.manifest.version === running.version ? 0 : 1);
  if (order !== 0) return order < 0;
  return running.digest === undefined || running.digest === release.digest;
};
