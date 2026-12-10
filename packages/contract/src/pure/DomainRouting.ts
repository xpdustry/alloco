/**
 * What an `http` domain may say about where its requests go: a redirect, or path prefixes routed
 * to other HTTP ports. Shared by the server's checks and the panel's form.
 */

export const MAX_ROUTES = 32;
export const MAX_PATH_LENGTH = 128;
export const MAX_REDIRECT_LENGTH = 2048;
export const REDIRECT_STATUSES = [301, 302, 307, 308] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

export interface Redirect {
  readonly to: string;
  readonly status: RedirectStatus;
  readonly preservePath: boolean;
}

export interface PathRoute {
  readonly path: string;
  readonly stripPrefix: boolean;
}

/** A refused field: `pointer` is the JSON Pointer of the field in the request body. */
export interface Problem {
  readonly pointer: string;
  readonly detail: string;
}

/** RFC 3986 `pchar` without `%`: Caddy matches escaped paths by their own rules. */
const SEGMENT = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/u;
/** Printable ASCII without what a Caddy placeholder (`{…}`, `\`) or a header value would misread. */
const URL_CHARACTERS = /^[\x21-\x7e]+$/u;
const PLACEHOLDER = /[{}\\]/u;
/**
 * A scheme then `//` and a host: `URL` also parses `https:host` and `https:/host`, which a browser
 * resolves against the redirecting page as a path, and `https:///host`, which other clients may.
 */
const EXPLICIT_AUTHORITY = /^https?:\/\/[^/?#]/iu;

/** Why `path` is no route prefix such as `/api/*`, or `undefined` when it is one. */
export const pathProblem = (path: string): string | undefined => {
  if (!path.startsWith("/")) return "Path must start with /, such as /api/*.";
  if (path === "/*")
    return "/* already goes to the domain's own port: route a narrower prefix, such as /api/*.";
  if (!path.endsWith("/*")) return "Path must end with /*, such as /api/*.";
  if (path.length > MAX_PATH_LENGTH) return `Path must be at most ${MAX_PATH_LENGTH} characters.`;
  for (const segment of path.slice(1, -2).split("/")) {
    if (segment === "") return "Path must not contain an empty segment (//).";
    if (segment === "." || segment === "..") return "Path must not contain . or .. segments.";
    if (!SEGMENT.test(segment)) {
      return "Path segments may only contain letters, digits and -._~!$&'()+,;=:@";
    }
  }
  return undefined;
};

/** The prefix a request path starts with, without the `/*`: `/api` for `/api/*`. */
export const prefixOf = (path: string): string => path.slice(0, -2);

/** Caddy matches paths without regard to case, so `/API/*` and `/api/*` are the same route. */
const pathKey = (path: string) => path.toLowerCase();

const coveredBy = (hostname: string, host: string) => {
  if (!hostname.startsWith("*.")) return host === hostname;
  const suffix = hostname.slice(1);
  return host.endsWith(suffix) && !host.slice(0, -suffix.length).includes(".");
};

const problemOf = (hostname: string, redirect: Redirect): Problem | undefined => {
  const at = (field: string, detail: string): Problem => ({
    pointer: `/redirect/${field}`,
    detail,
  });
  const { to } = redirect;
  if (!URL_CHARACTERS.test(to) || PLACEHOLDER.test(to)) {
    return at(
      "to",
      "Use printable ASCII without spaces, {, } or \\: percent-encode other characters, or use punycode for hostnames.",
    );
  }
  const url = EXPLICIT_AUTHORITY.test(to) ? URL.parse(to) : null;
  if (url === null || url.hostname === "") {
    return at("to", "Use an absolute https:// or http:// URL with a host.");
  }
  if (canonicalRedirect(to).length > MAX_REDIRECT_LENGTH) {
    return at("to", `Redirect URL must be at most ${MAX_REDIRECT_LENGTH} characters.`);
  }
  if (url.username !== "" || url.password !== "") {
    return at("to", "Remove the user name and password from the URL.");
  }
  if (coveredBy(hostname.toLowerCase(), url.hostname.replace(/\.$/u, ""))) {
    return at("to", "Redirecting to this domain's own hostname would loop forever.");
  }
  if (redirect.preservePath && (to.includes("?") || to.includes("#"))) {
    return at("preservePath", "Remove ? and # from the target URL, or uncheck this option.");
  }
  if (!REDIRECT_STATUSES.includes(redirect.status)) {
    return at("status", "Pick 301, 302, 307 or 308.");
  }
  return undefined;
};

/**
 * Why `to` is no redirect target for `hostname`, or `undefined` when it is one. Checked as typed and
 * as `canonicalRedirect` stores it: parsing decodes a percent-encoded host, so `https://%7b.example`
 * becomes `https://{.example`.
 */
export const redirectProblem = (hostname: string, redirect: Redirect): Problem | undefined =>
  problemOf(hostname, redirect) ??
  problemOf(hostname, { ...redirect, to: canonicalRedirect(redirect.to) });

/**
 * The redirect URL `to`, taken by `redirectProblem`, as browsers read it: the scheme and host in
 * lower case, a default port dropped, the path and query percent-encoded where needed. A bare host
 * keeps its form, so `https://x.example` and `https://x.example/` each stay as typed.
 */
export const canonicalRedirect = (to: string): string => {
  const url = URL.parse(to);
  if (url === null) return to;
  const bare = url.pathname === "/" && url.search === "" && url.hash === "" && !to.endsWith("/");
  return bare && url.href.endsWith("/") ? url.href.slice(0, -1) : url.href;
};

/** The first of `routes` refused, by its place in the list; `undefined` when every one is taken. */
export const routesProblem = (routes: ReadonlyArray<PathRoute>): Problem | undefined => {
  if (routes.length > MAX_ROUTES) {
    return { pointer: "/routes", detail: `A domain can have at most ${MAX_ROUTES} path routes.` };
  }
  const seen = new Map<string, number>();
  for (const [index, route] of routes.entries()) {
    const problem = pathProblem(route.path);
    if (problem !== undefined) return { pointer: `/routes/${index}/path`, detail: problem };
    const earlier = seen.get(pathKey(route.path));
    if (earlier !== undefined) {
      return {
        pointer: `/routes/${index}/path`,
        detail: `${route.path} is already routed by Route ${earlier + 1} (paths are case-insensitive).`,
      };
    }
    seen.set(pathKey(route.path), index);
  }
  return undefined;
};

/** Longest path first, so the most specific route answers; ties go by path, ignoring case. */
export const byPrecedence = <R extends PathRoute>(routes: ReadonlyArray<R>): ReadonlyArray<R> =>
  [...routes].sort((one, other) => {
    const [left, right] = [pathKey(one.path), pathKey(other.path)];
    return other.path.length - one.path.length || (left < right ? -1 : left > right ? 1 : 0);
  });
