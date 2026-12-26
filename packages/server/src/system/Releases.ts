/**
 * Reads the release feed: the `manifest.json` a release publishes, fetched only from the URL the
 * node was configured with (never one a request names), over HTTPS, bounded in size and time, and
 * accepted only when every image in it is pinned by digest.
 */
import { KiB } from "@alloco/core/http/BoundedBody.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as HttpsFetch from "./HttpsFetch.ts";
import * as Manifest from "./Manifest.ts";
import { parseVersion } from "./ReleaseVersion.ts";
import { UpdaterUnavailable } from "./SystemErrors.ts";

export const DEFAULT_MANIFEST_URL =
  "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";

const MAX_BYTES = 64 * KiB;
const TIMEOUT = Duration.seconds(10);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PINNED = /^[\w./:-]+@(sha256:[0-9a-f]{64})$/u;

const unavailable = (detail: string) => UpdaterUnavailable.make({ detail });

/** Plain `http:` only reaches loopback (a local mirror under test); anything else must be HTTPS. */
export const urlProblem = (url: URL): string | undefined => {
  if (url.username !== "" || url.password !== "") return "the release feed URL holds credentials";
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return undefined;
  return `the release feed must be served over HTTPS, not ${url.protocol}//${url.host}`;
};

/** The digest an image reference is pinned by, or `undefined` when it is not. */
const digestOf = (image: string) => PINNED.exec(image)?.[1];

const fetchText = (url: string) =>
  HttpsFetch.fetchBounded(url, {
    urlProblem,
    maxBytes: MAX_BYTES,
    timeout: TIMEOUT,
    headers: { accept: "application/json" },
  }).pipe(
    Effect.mapError((error) =>
      unavailable(error.reason === "refused" ? error.detail : `the release feed: ${error.detail}`),
    ),
    Effect.flatMap((fetched) =>
      fetched._tag === "missing"
        ? Effect.fail(unavailable("the release feed answered 404"))
        : Effect.succeed(new TextDecoder().decode(HttpsFetch.joined(fetched.chunks, fetched.size))),
    ),
  );

/** Refuses a manifest with an odd version or any image not pinned by `@sha256:` digest. */
const pinnedProblem = (manifest: Manifest.Manifest): string | undefined => {
  const version = parseVersion(manifest.version);
  if (version === undefined || version.dev)
    return `its version ${manifest.version} is not a CalVer release`;
  const images = [
    ["alloco", manifest.images.alloco],
    ["gateway", Manifest.imageOf(manifest.images.gateway)],
    ["builder", Manifest.imageOf(manifest.images.builder)],
  ] as const;
  for (const [name, image] of images) {
    if (image !== undefined && digestOf(image) === undefined) {
      return `its ${name} image ${image} is not pinned by digest (@sha256:...)`;
    }
  }
  return undefined;
};

export interface Release {
  readonly manifest: Manifest.Manifest;
  /** Digest `images.alloco` is pinned by. */
  readonly digest: string;
}

/** Fetches and validates the manifest at `url`, the node's configured release feed. */
export const fetchLatest = Effect.fn("Releases.fetchLatest")(function* (url: string) {
  const text = yield* fetchText(url);
  const manifest = yield* Manifest.parse(text).pipe(
    Effect.mapError(() =>
      unavailable('the release feed did not answer a manifest with a "version" and "images"'),
    ),
  );
  const problem = pinnedProblem(manifest);
  if (problem !== undefined) return yield* unavailable(`the latest release is refused: ${problem}`);
  const digest = digestOf(manifest.images.alloco) ?? "";
  const release: Release = { manifest, digest };
  return release;
});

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
