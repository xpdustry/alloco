/**
 * Where one owner's names end. A zone is a registrable domain: the public suffix (`com`, `co.uk`,
 * and suffixes operators hand out names under, such as `github.io`) plus one label. A proof at a
 * zone's apex stands for every name beneath it, so a public suffix is never a zone: whoever may
 * publish a record there is not the owner of the names under it.
 */
import * as Str from "effect/String";
import * as Tldts from "tldts";

const withoutWildcard = (hostname: string) => Str.replace(/^\*\./u, "")(hostname);

/**
 * The zone holding `hostname`, by the public suffix list this build ships; `null` when the name is
 * itself a public suffix. A suffix the list does not know counts as an ordinary top-level domain.
 */
export const of = (hostname: string): string | null =>
  Tldts.getDomain(withoutWildcard(hostname), {
    allowPrivateDomains: true,
    validateHostname: false,
  });

/** Returns true if `hostname` is `name` or lies beneath it. */
export const covers = (name: string, hostname: string): boolean => {
  const bare = withoutWildcard(hostname);
  return bare === name || Str.endsWith(`.${name}`)(bare);
};

/**
 * Returns true if `hostname` names anything in `zone`: what `covers` finds, and for a wildcard
 * also a zone strictly beneath its base, which the wildcard stands for in part.
 */
export const touches = (zone: string, hostname: string): boolean =>
  covers(zone, hostname) ||
  (hostname.startsWith("*.") && Str.endsWith(`.${withoutWildcard(hostname)}`)(zone));
