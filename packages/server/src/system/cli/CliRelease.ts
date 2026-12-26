/**
 * The published `alloco` binaries (`scripts/Build.ts`), as a standalone CLI sees them: the latest
 * version from the release manifest, then that version's own binary and checksum, so a release
 * published between the two requests never mixes them.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a streamed SHA-256 has no Effect equivalent, and this zone does not reach crypto/.
import * as NodeCrypto from "node:crypto";

import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as ByteSize from "effect/ByteSize";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as HostBinary from "../HostBinary.ts";
import * as Releases from "../Releases.ts";
import { OfflineFailed } from "./Failure.ts";

const RELEASES_URL = "https://github.com/xpdustry/alloco/releases";
const MAX_REDIRECTS = 5;
const MAX_CHECKSUM = ByteSize.kibibytes(1);
const MAX_BINARY_MIB = 512;
const CHECKSUM_TIMEOUT = Duration.seconds(10);

export interface StandaloneCli {
  /** The running binary, symlinks resolved. */
  readonly path: string;
  /** Its name among a release's assets. */
  readonly asset: string;
}

const NOT_RELEASES: Readonly<Record<string, string>> = {
  image:
    "This alloco is part of a container image, so it cannot update itself. Use a newer image instead",
  nix: "This alloco is a Nix package, so it cannot update itself. Upgrade the package instead (nix profile upgrade)",
};

/** The running binary if it is a release's, or why it is not. */
export const Running = Context.Reference<Result.Result<StandaloneCli, string>>(
  "alloco/system/Running",
  {
    defaultValue: () => {
      if (!Bun.isStandaloneExecutable) {
        return Result.fail(
          "This alloco runs from a checkout, so it cannot update itself. Pull and rebuild instead",
        );
      }
      // oxlint-disable-next-line effecttsgo/process-env -- the node image and the Nix package set it, fixed for the process.
      const packaged = process.env["ALLOCO_PACKAGED"] ?? "";
      if (packaged !== "") {
        return Result.fail(
          NOT_RELEASES[packaged] ??
            `This alloco is packaged by ${packaged}, so it cannot update itself. Update the package instead`,
        );
      }
      return Result.succeed({
        path: process.execPath,
        // oxlint-disable-next-line alloco/no-global-process-runtime -- which binary this is, fixed when it was built.
        asset: `alloco-${process.platform}-${process.arch}`,
      });
    },
  },
);

const failed = (detail: string) => OfflineFailed.make({ detail });

/** The running binary, which `self-update` may replace: a release that does not belong to a node. */
export const standalone = Effect.gen(function* () {
  const running = yield* Running;
  if (Result.isFailure(running)) return yield* failed(running.failure);
  const node = yield* HostBinary.nodeOf(running.success.path);
  if (Option.isSome(node)) {
    const { root, marker } = node.value;
    return yield* failed(
      `This alloco belongs to the node in ${root}, which replaces it when it updates. Update the node in the panel under Node › System. If this is only a copy, remove ${marker}`,
    );
  }
  return running.success;
});

/** GitHub's releases, or a mirror laid out like them. */
const releasesUrl = Config.NonEmptyString("ALLOCO_RELEASES_URL").pipe(
  Config.withDefault(RELEASES_URL),
  Config.map((url) => url.replace(/\/+$/u, "")),
);

export const latestVersion = Effect.gen(function* () {
  const releases = yield* releasesUrl;
  const release = yield* Releases.fetchLatest(`${releases}/latest/download/manifest.json`);
  return release.manifest.version;
});

/** Opens a release file, following redirects only to places the release feed may be served from. */
const open = Effect.fn("CliRelease.open")(function* (url: string) {
  const http = yield* HttpClient.HttpClient;
  if (!URL.canParse(url)) return yield* failed(`${url} is not a URL`);
  let at = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const problem = Releases.urlProblem(at);
    if (problem !== undefined) return yield* failed(problem);
    const response = yield* http
      .execute(HttpClientRequest.get(at.href))
      .pipe(Effect.mapError(() => failed(`${at.host} does not answer`)));
    const location = response.headers["location"];
    if (response.status >= 300 && response.status < 400 && location !== undefined) {
      if (!URL.canParse(location, at.href)) return yield* failed(`${at.host} redirects nowhere`);
      at = new URL(location, at);
      continue;
    }
    if (response.status === 404) return yield* failed(`the release has no ${url}`);
    if (response.status !== 200) return yield* failed(`${at.host} answered ${response.status}`);
    return response;
  }
  return yield* failed(`${url} redirected more than ${MAX_REDIRECTS} times`);
});

/** The digest `sha256sum` printed for `asset`, and for no other file. */
const checksum = Effect.fn("CliRelease.checksum")(
  function* (url: string, asset: string) {
    const response = yield* open(url);
    const unreadable = failed(`cannot read ${url}`);
    const text = yield* response.stream.pipe(
      Stream.mapError(() => unreadable),
      Stream.limitBytes(MAX_CHECKSUM, () => Stream.fail(unreadable)),
      Stream.decodeText,
      Stream.mkString,
    );
    const [digest, name, ...rest] = text.trim().split(/\s+\*?/u);
    if (
      digest === undefined ||
      !/^[0-9a-f]{64}$/u.test(digest) ||
      name !== asset ||
      rest.length > 0
    ) {
      return yield* failed(`${url} is not a SHA-256 checksum of ${asset}`);
    }
    return digest;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CHECKSUM_TIMEOUT,
    orElse: () => Effect.fail(failed("the release's checksum took too long to download")),
  }),
);

/** The bytes written so far, and all there are when the server said. */
export type OnBytes = (received: number, total: number | undefined) => Effect.Effect<void>;

const lengthOf = (header: string | undefined) => {
  const length = header === undefined ? Number.NaN : Number(header);
  return Number.isSafeInteger(length) && length > 0 ? length : undefined;
};

/** Writes `version`'s `asset` to `file`, and fails unless it is what was published. */
export const download = Effect.fn("CliRelease.download")(function* (
  version: string,
  asset: string,
  file: FileSystem.File,
  onBytes: OnBytes = () => Effect.void,
) {
  const releases = yield* releasesUrl;
  const url = `${releases}/download/v${version}/${asset}`;
  const expected = yield* checksum(`${url}.sha256`, asset);
  const response = yield* open(url);
  const total = lengthOf(response.headers["content-length"]);
  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  yield* onBytes(0, total);
  yield* response.stream.pipe(
    Stream.mapError(() => failed(`the download of ${asset} was cut short`)),
    Bounded.each(
      Effect.fnUntraced(function* (chunk: Uint8Array) {
        size += chunk.length;
        if (size > MAX_BINARY_MIB * 1024 * 1024) {
          return yield* failed(`${asset} is over ${MAX_BINARY_MIB} MiB`);
        }
        hash.update(chunk);
        yield* file
          .writeAll(chunk)
          .pipe(Effect.mapError((error) => failed(`cannot save ${asset}: ${error.message}`)));
        yield* onBytes(size, total);
      }),
    ),
  );
  const actual = hash.digest("hex");
  if (actual !== expected) {
    return yield* failed(
      `${asset} ${version} does not match its checksum (expected ${expected}, got ${actual})`,
    );
  }
}, Effect.scoped);
