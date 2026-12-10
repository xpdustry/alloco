/**
 * Image references as Docker reads them (distribution/reference `ParseNormalizedNamed`), so the
 * registry alloco picks credentials for is the registry the daemon then calls.
 */
import * as Result from "effect/Result";

export const DOCKER_HUB = "docker.io";
const LEGACY_DOCKER_HUB = "index.docker.io";
const OFFICIAL_PREFIX = "library/";
const NAME_MAX = 255;

/* distribution/reference `regexp.go`. */
const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/u;
const DOMAIN_COMPONENT = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
const DOMAIN = new RegExp(
  `^(?:${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*|\\[[a-fA-F0-9:]+\\])(?::[0-9]+)?$`,
  "u",
);
const TAG = /^[\w][\w.-]{0,127}$/u;
/** Only sha256, the digest alloco pins and compares; the daemon checks its hex itself. */
const DIGEST = /^sha256:[A-Za-z0-9]+$/u;
const IMAGE_ID = /^[a-f0-9]{64}$/u;

export interface ImageReference {
  /** The registry host as written, `docker.io` for Docker Hub. */
  readonly domain: string;
  /** The repository path within it, `library/` included for official images. */
  readonly path: string;
  readonly tag: string | undefined;
  readonly digest: string | undefined;
}

/** Docker's `splitDockerDomain`: a first component with `.` or `:`, `localhost`, or any uppercase is a host. */
const splitDomain = (name: string): readonly [string, string] => {
  const slash = name.indexOf("/");
  const first = slash === -1 ? "" : name.slice(0, slash);
  const isHost =
    slash !== -1 &&
    (first.includes(".") ||
      first.includes(":") ||
      first === "localhost" ||
      first.toLowerCase() !== first);
  const [domain, remainder] = isHost
    ? [first === LEGACY_DOCKER_HUB ? DOCKER_HUB : first, name.slice(slash + 1)]
    : [DOCKER_HUB, name];
  return domain === DOCKER_HUB && !remainder.includes("/")
    ? [domain, OFFICIAL_PREFIX + remainder]
    : [domain, remainder];
};

/** Parses `ref` as Docker would, refusing names Docker refuses and digests other than sha256. */
export const parse = (ref: string): Result.Result<ImageReference, string> => {
  if (IMAGE_ID.test(ref)) return Result.fail("a bare image id is not a reference");
  const at = ref.indexOf("@");
  const named = at === -1 ? ref : ref.slice(0, at);
  const digest = at === -1 ? undefined : ref.slice(at + 1);
  if (digest !== undefined && !DIGEST.test(digest)) {
    return Result.fail("the digest must be a sha256 one");
  }
  const [domain, remainder] = splitDomain(named);
  const colon = remainder.lastIndexOf(":");
  const path = colon === -1 ? remainder : remainder.slice(0, colon);
  const tag = colon === -1 ? undefined : remainder.slice(colon + 1);
  if (tag !== undefined && !TAG.test(tag)) return Result.fail(`"${tag}" is not a valid tag`);
  if (!DOMAIN.test(domain)) return Result.fail(`"${domain}" is not a valid registry host`);
  if (path.toLowerCase() !== path) return Result.fail("the repository name must be lowercase");
  if (!path.split("/").every((component) => PATH_COMPONENT.test(component))) {
    return Result.fail(`"${path}" is not a valid repository name`);
  }
  // distribution/reference v0.6.0 bounds the path alone, not the host before it.
  if (path.length > NAME_MAX) {
    return Result.fail(`the repository name is longer than ${NAME_MAX} characters`);
  }
  return Result.succeed({ domain, path, tag, digest });
};

/**
 * Docker's `FamiliarName`: no `docker.io/` host and no `library/` on official images, unless the
 * short name would read back as another registry (`docker.io/localhost/app` is not `localhost/app`).
 */
const familiarName = (ref: ImageReference): string => {
  const full = `${ref.domain}/${ref.path}`;
  if (ref.domain !== DOCKER_HUB) return full;
  const official = ref.path.slice(OFFICIAL_PREFIX.length);
  const short =
    ref.path.startsWith(OFFICIAL_PREFIX) && !official.includes("/") ? official : ref.path;
  const [domain, path] = splitDomain(short);
  return domain === ref.domain && path === ref.path ? short : full;
};

/** The reference in Docker's familiar spelling where it reads back to the same registry. */
export const familiar = (ref: ImageReference): string =>
  familiarName(ref) +
  (ref.tag === undefined ? "" : `:${ref.tag}`) +
  (ref.digest === undefined ? "" : `@${ref.digest}`);

/** The reference to `digest` in `ref`'s repository, tag dropped. */
export const pinnedTo = (ref: ImageReference, digest: string): string =>
  familiar({ ...ref, tag: undefined, digest });
