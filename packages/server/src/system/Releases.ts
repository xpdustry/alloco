/**
 * Reads the release feed: the `manifest.json` a release publishes, fetched only from the URL the
 * node was configured with (never one a request names), over HTTPS, bounded in size and time, and
 * accepted only when every image in it is pinned by digest.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { KiB, readText } from "#gateway/BoundedBody.ts";

import { UpdaterUnavailable } from "./Errors.ts";
import * as Manifest from "./Manifest.ts";

export const DEFAULT_MANIFEST_URL =
  "https://github.com/xpdustry/alloco/releases/latest/download/manifest.json";

const MAX_BYTES = 64 * KiB;
const TIMEOUT = Duration.seconds(10);
/** GitHub's `releases/latest/download` answers with two redirects before the asset itself. */
const MAX_REDIRECTS = 5;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/u;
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
      if (location === undefined || !URL.canParse(location, at)) {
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

/** Refuses a manifest with an odd version or any image not pinned by `@sha256:` digest. */
const pinnedProblem = (manifest: Manifest.Manifest): string | undefined => {
  if (!VERSION.test(manifest.version)) return `its version ${manifest.version} is not a version`;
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
export const fetchLatest = Effect.fn("Releases.fetchLatest")(
  function* (url: string) {
    if (!URL.canParse(url)) return yield* unavailable("the release feed URL is not a URL");
    const text = yield* fetchText(new URL(url));
    const manifest = yield* Manifest.parse(text).pipe(
      Effect.mapError(() =>
        unavailable('the release feed did not answer a manifest with a "version" and "images"'),
      ),
    );
    const problem = pinnedProblem(manifest);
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

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

const compareIdentifiers = (left: string, right: string) => {
  const numeric = /^\d+$/u;
  if (numeric.test(left) && numeric.test(right)) return Number(left) - Number(right);
  if (numeric.test(left)) return -1;
  if (numeric.test(right)) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
};

const comparePrerelease = (left: string | undefined, right: string | undefined) => {
  if (left === undefined || right === undefined) {
    return left === right ? 0 : left === undefined ? 1 : -1;
  }
  const lefts = left.split(".");
  const rights = right.split(".");
  for (let index = 0; index < Math.min(lefts.length, rights.length); index++) {
    const order = compareIdentifiers(lefts[index] ?? "", rights[index] ?? "");
    if (order !== 0) return order;
  }
  return lefts.length - rights.length;
};

/** Orders two versions by semver precedence: negative when `left` is older, `undefined` if either is not semver. */
export const compareVersions = (left: string, right: string): number | undefined => {
  const a = SEMVER.exec(left);
  const b = SEMVER.exec(right);
  if (a === null || b === null) return undefined;
  for (const index of [1, 2, 3]) {
    const order = Number(a[index]) - Number(b[index]);
    if (order !== 0) return order;
  }
  return comparePrerelease(a[4], b[4]);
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
