/**
 * Canonicalizes `https://` Git URLs before token matching: rejects credentials, queries,
 * fragments, dot segments, and encoded path separators so `within` compares normalized prefixes.
 */
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import * as Hostnames from "#domains/Hostnames.ts";

export type Canonical = { readonly url: string } | { readonly problem: string };

/** Matches `.` or `..` (including percent-encoded forms that `URL.parse` would collapse). */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/iu;
/** Matches percent-encoded `/` or `\` that remote servers might decode into path separators. */
const ENCODED_SEPARATOR = /%(?:2f|5c)/iu;

const rawPath = (input: string) => {
  const rest = Str.replace(/^https:\/\/[^/\\]*/iu, "")(input);
  return Str.split(/[?#]/u)(rest)[0] ?? "";
};

export const canonical = (input: string): Canonical => {
  const trimmed = Str.trim(input);
  const url = URL.parse(trimmed);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    Str.includes("?")(trimmed) ||
    Str.includes("#")(trimmed)
  ) {
    return { problem: "Use an https:// URL without credentials, query or fragment." };
  }
  const path = rawPath(trimmed);
  if (
    ENCODED_SEPARATOR.test(path) ||
    Arr.some(Str.split(/[/\\]/u)(path), (segment) => DOT_SEGMENT.test(segment))
  ) {
    return { problem: "The path cannot hold `.` or `..` segments or encoded slashes." };
  }
  const host = Hostnames.check(url.hostname);
  if ("problem" in host) return { problem: `The host: ${host.problem}` };
  if (host.wildcard) return { problem: "The host cannot be a wildcard." };
  const port = url.port === "" ? "" : `:${url.port}`;
  return { url: `https://${host.hostname}${port}${Str.replace(/\/+$/u, "")(url.pathname)}` };
};

/** Returns true if canonical `url` equals `prefix` or lies under it on a path-segment boundary. */
export const within = (url: string, prefix: string): boolean =>
  url === prefix || Str.startsWith(`${prefix}/`)(url);
