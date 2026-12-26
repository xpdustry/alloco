/**
 * GitHub as the mod manager reads it: the Mindustry mod list, a repository's latest release and
 * its file, and the mod list's icons. Only GitHub's own hosts are reached and requests are built
 * from a repository name. Equal requests in flight are merged, answers are kept
 * for a while and failures for a minute, so a busy panel does not spend GitHub's hourly limit.
 */
import * as Background from "@alloco/core/fibers/Background.ts";
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as HttpsFetch from "#system/HttpsFetch.ts";

const HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const MAX_MOD_BYTES = 64 * MiB;
const MAX_JSON_BYTES = 4 * MiB;
const MAX_ICON_BYTES = 64 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MOD_LIST = "https://raw.githubusercontent.com/Anuken/MindustryMods/master/mods.json";
const ICONS = "https://raw.githubusercontent.com/Anuken/MindustryMods/master/icons/";

const urlProblem = (url: URL) =>
  url.protocol !== "https:" || url.port !== "" || url.username !== "" || !HOSTS.has(url.hostname)
    ? `${url.host} is not a GitHub host alloco downloads from`
    : undefined;

const policy = (maxBytes: number, timeout: Duration.Input, accept: string): HttpsFetch.Policy => ({
  urlProblem,
  maxBytes,
  timeout: Duration.fromInputUnsafe(timeout),
  headers: { accept, "user-agent": "alloco", "x-github-api-version": "2022-11-28" },
});

const JSON_POLICY = policy(MAX_JSON_BYTES, "20 seconds", "application/vnd.github+json");

export interface Listing {
  readonly repo: string;
  readonly name: string;
  readonly author: string | null;
  readonly description: string;
  readonly stars: number;
  readonly version: string | null;
  readonly minGameVersion: string | null;
  readonly java: boolean;
  readonly iconHash: string | null;
  readonly updatedAt: string | null;
}

const Listed = Schema.Struct({
  repo: Schema.String,
  name: Schema.String,
  author: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  stars: Schema.optional(Schema.Finite),
  version: Schema.optional(Schema.String),
  minGameVersion: Schema.optional(Schema.String),
  hasJava: Schema.optional(Schema.Boolean),
  iconHash: Schema.optional(Schema.String),
  lastUpdated: Schema.optional(Schema.String),
});

const Release = Schema.Struct({
  tag_name: Schema.String,
  assets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      size: Schema.Finite,
      browser_download_url: Schema.String,
    }),
  ),
});
type Release = typeof Release.Type;

const decodeEach = Schema.decodeUnknownOption(Listed);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRelease = Schema.decodeUnknownEffect(Release);
const decoder = new TextDecoder();

const notJson = (url: string) =>
  HttpsFetch.FetchFailed.make({
    reason: "status",
    detail: `${new URL(url).host} did not answer JSON`,
  });

const fetchJson = (url: string) =>
  HttpsFetch.fetchBounded(url, JSON_POLICY).pipe(
    Effect.flatMap((fetched) =>
      fetched._tag === "missing"
        ? Effect.succeed(Option.none<unknown>())
        : decodeJson(decoder.decode(HttpsFetch.joined(fetched.chunks, fetched.size))).pipe(
            Effect.mapBoth({ onSuccess: Option.some, onFailure: () => notJson(url) }),
          ),
    ),
  );

const modList = Effect.map(fetchJson(MOD_LIST), (found) => {
  const raw = Option.getOrUndefined(found);
  return (Array.isArray(raw) ? raw : []).flatMap((each: unknown) =>
    Option.match(decodeEach(each), {
      onNone: () => [],
      onSome: (mod): Array<Listing> => [
        {
          repo: mod.repo,
          name: mod.name,
          author: mod.author ?? null,
          description: mod.description ?? "",
          stars: mod.stars ?? 0,
          version: mod.version ?? null,
          minGameVersion: mod.minGameVersion ?? null,
          java: mod.hasJava ?? false,
          iconHash: mod.iconHash ?? null,
          updatedAt: mod.lastUpdated ?? null,
        },
      ],
    }),
  );
});

const latestOf = (repo: string) => {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  return Effect.flatMap(fetchJson(url), (found) =>
    Option.isNone(found)
      ? Effect.succeedNone
      : decodeRelease(found.value).pipe(
          Effect.mapBoth({ onFailure: () => notJson(url), onSuccess: Option.some }),
        ),
  );
};

const iconOf = (repo: string) =>
  HttpsFetch.fetchBounded(
    `${ICONS}${repo.replace("/", "_")}`,
    policy(MAX_ICON_BYTES, "10 seconds", "image/png"),
  ).pipe(
    Effect.map((fetched) => {
      if (fetched._tag === "missing") return Option.none<Uint8Array>();
      const bytes = HttpsFetch.joined(fetched.chunks, fetched.size);
      return PNG.every((byte, index) => bytes[index] === byte) ? Option.some(bytes) : Option.none();
    }),
  );

const kept = (success: Duration.Input) => (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? success : "1 minute";

interface Shape {
  readonly listing: Effect.Effect<ReadonlyArray<Listing>, HttpsFetch.FetchFailed>;
  /** The mod list if it is already here, or nothing while it is fetched in the background. */
  readonly known: Effect.Effect<ReadonlyArray<Listing>>;
  /** Asks GitHub every time, so an install or update never acts on an older answer. */
  readonly latest: (repo: string) => Effect.Effect<Option.Option<Release>, HttpsFetch.FetchFailed>;
  /** A PNG of at most 64 KiB, for a repository in the mod list that has one. */
  readonly icon: (
    repo: string,
    hash: string,
  ) => Effect.Effect<Option.Option<Uint8Array>, HttpsFetch.FetchFailed>;
  readonly download: (url: string) => Effect.Effect<
    {
      readonly chunks: ReadonlyArray<Uint8Array>;
      readonly size: number;
      readonly sha256: string;
    },
    HttpsFetch.FetchFailed
  >;
}

export class ModSources extends Context.Service<ModSources, Shape>()("alloco/mods/ModSources") {}

const make = Effect.gen(function* () {
  const listings = yield* Cache.makeWith(
    (): Effect.Effect<ReadonlyArray<Listing>, HttpsFetch.FetchFailed, HttpClient.HttpClient> =>
      modList,
    { capacity: 1, timeToLive: kept("30 minutes") },
  );
  const icons = yield* Cache.makeWith((key: string) => iconOf(key.slice(0, key.indexOf("#"))), {
    capacity: 1024,
    timeToLive: kept("1 day"),
  });
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  return ModSources.of({
    listing: Cache.get(listings, "mods"),
    known: Effect.flatMap(Cache.getSuccess(listings, "mods"), (found) =>
      Option.isSome(found)
        ? Effect.succeed(found.value)
        : Effect.as(Background.forkIn(scope)(Effect.ignore(Cache.get(listings, "mods"))), []),
    ),
    latest: (repo) => latestOf(repo).pipe(Effect.provideService(HttpClient.HttpClient, http)),
    icon: (repo, hash) => Cache.get(icons, `${repo}#${hash}`),
    download: (url) =>
      HttpsFetch.fetchBounded(url, policy(MAX_MOD_BYTES, "2 minutes", "*/*")).pipe(
        Effect.filterOrFail(
          (fetched) => fetched._tag === "found",
          () => HttpsFetch.FetchFailed.make({ reason: "status", detail: "GitHub answered 404" }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
      ),
  });
});

export const layer = Layer.effect(ModSources, make);
