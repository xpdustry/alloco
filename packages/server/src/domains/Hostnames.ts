import * as NodeNet from "node:net";

import { Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Tldts from "tldts";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const DIGITS = /^\d+$/u;
const ASCII = /^[!-~]+$/u;
export type Checked =
  | { readonly hostname: string; readonly wildcard: boolean }
  | { readonly problem: string };

/** Normalizes and validates a hostname (allows `*.` only as the leading label). */
export const check = (input: string): Checked => {
  const trimmed = Str.toLowerCase(Str.trim(input));
  const hostname = Str.endsWith(".")(trimmed) ? Str.slice(0, -1)(trimmed) : trimmed;
  if (hostname === "") return { problem: "The hostname is empty." };
  if (!ASCII.test(hostname)) {
    return { problem: "Write an international hostname in its punycode (xn--) form." };
  }
  const bare = Str.startsWith("[")(hostname) ? Str.slice(1, -1)(hostname) : hostname;
  if (NodeNet.isIP(bare) !== 0 || Str.includes(":")(hostname)) {
    return { problem: "An IP address cannot be claimed as a domain." };
  }
  if (hostname.length > Gateway.MAX_HOSTNAME_LENGTH)
    return { problem: "The hostname is longer than 253 characters." };
  const labels = Str.split(hostname, ".");
  const wildcard = labels[0] === "*";
  const named = wildcard ? Arr.drop(labels, 1) : labels;
  if (named.length < 2)
    return { problem: "Use a fully qualified hostname, such as play.example.com." };
  const bad = Arr.findFirst(named, (label) => !LABEL.test(label));
  if (bad._tag === "Some") {
    return {
      problem: Str.includes("*")(bad.value)
        ? "A wildcard may only be the whole first label, as in *.example.com."
        : `"${bad.value}" is not a valid hostname label.`,
    };
  }
  if (DIGITS.test(named.at(-1) ?? "")) {
    return { problem: "The top-level domain cannot be all digits." };
  }
  return { hostname, wildcard };
};

export const withoutWildcard = (hostname: string) => hostname.replace(/^\*\./u, "");

export const parentOf = (hostname: string) => hostname.slice(hostname.indexOf(".") + 1);

/** `name`, then each name above it, down to its top-level domain. */
export const ancestry = (name: string): ReadonlyArray<string> => {
  const labels = Str.split(name, ".");
  return Arr.map(Arr.range(0, labels.length - 1), (index) =>
    Arr.join(Arr.drop(labels, index), "."),
  );
};

/**
 * Where one owner's names end: a registrable domain, which is the public suffix (`com`, `co.uk`,
 * and suffixes operators hand out names under, such as `github.io`) plus one label. A proof at a
 * zone's apex stands for every name beneath it, so a public suffix is never a zone: whoever may
 * publish a record there is not the owner of the names under it.
 *
 * The zone holding `hostname`, by the public suffix list this build ships; `null` when the name is
 * itself a public suffix. A suffix the list does not know counts as an ordinary top-level domain.
 */
export const zoneOf = (hostname: string): string | null =>
  Tldts.getDomain(withoutWildcard(hostname), {
    allowPrivateDomains: true,
    validateHostname: false,
  });

/** Returns true if `hostname` is `name` or lies beneath it. */
export const covers = (name: string, hostname: string): boolean => {
  const bare = withoutWildcard(hostname);
  return bare === name || Str.endsWith(`.${name}`)(bare);
};
