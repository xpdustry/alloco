import * as NodeNet from "node:net";

import * as Arr from "effect/Array";
import * as Str from "effect/String";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const DIGITS = /^\d+$/u;
const ASCII = /^[!-~]+$/u;
/** RFC 1035 maximum presentation length (excluding trailing dot). */
export const MAX_LENGTH = 253;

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
  if (hostname.length > MAX_LENGTH)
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

export const within = (hostname: string, zone: string): boolean =>
  hostname === zone || Str.endsWith(`.${zone}`)(hostname);

/** `name`, then each name above it, down to its top-level domain. */
export const ancestry = (name: string): ReadonlyArray<string> => {
  const labels = Str.split(name, ".");
  return Arr.map(Arr.range(0, labels.length - 1), (index) =>
    Arr.join(Arr.drop(labels, index), "."),
  );
};
