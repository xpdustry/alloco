/**
 * Masks secrets in text that arrives in pieces: a secret split across two pieces is still masked,
 * as each push holds back the tail that could begin one until the next push or `flush` settles it.
 */
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";

const REDACTED = "[REDACTED]";

export interface Masker {
  /** The masked text `text` settles; whatever could still begin a secret waits for later pushes. */
  readonly push: (text: string) => string;
  /** The masked rest, once no more text comes. */
  readonly flush: () => string;
}

interface Found {
  readonly at: number;
  readonly length: number;
}

/** The leftmost whole secret in `text` from `from`, the longest one where several start. */
const firstMatch = (
  secrets: ReadonlyArray<string>,
  text: string,
  from: number,
): Found | undefined => {
  let best: Found | undefined = undefined;
  for (const secret of secrets) {
    const at = text.indexOf(secret, from);
    if (at === -1) continue;
    if (best === undefined || at < best.at || (at === best.at && secret.length > best.length)) {
      best = { at, length: secret.length };
    }
  }
  return best;
};

/** Where in `text` (from `from`) a secret starts that `text`'s end cuts short, else its length. */
const firstOpen = (secrets: ReadonlyArray<string>, text: string, from: number, longest: number) => {
  for (let at = Math.max(from, text.length - longest + 1); at < text.length; at += 1) {
    const rest = text.slice(at);
    if (Arr.some(secrets, (secret) => secret.length > rest.length && secret.startsWith(rest))) {
      return at;
    }
  }
  return text.length;
};

export const masker = (redact: ReadonlyArray<Redacted.Redacted<string>>): Masker => {
  const secrets = Arr.filter(Arr.dedupe(Arr.map(redact, Redacted.value)), (s) => s.length > 0);
  const longest = Arr.reduce(secrets, 0, (most, secret) => Math.max(most, secret.length));
  let held = "";

  const settle = (text: string, final: boolean) => {
    let out = "";
    let at = 0;
    for (;;) {
      const open = final ? text.length : firstOpen(secrets, text, at, longest);
      const found = firstMatch(secrets, text, at);
      if (found === undefined || found.at >= open) {
        held = text.slice(open);
        return out + text.slice(at, open);
      }
      out += text.slice(at, found.at) + REDACTED;
      at = found.at + found.length;
    }
  };

  return secrets.length === 0
    ? { push: (text) => text, flush: () => "" }
    : {
        push: (text) => settle(held + text, false),
        flush: () => settle(held, true),
      };
};

/** `text` with every secret of `redact` masked. */
export const masked = (redact: ReadonlyArray<Redacted.Redacted<string>>, text: string) => {
  const one = masker(redact);
  return one.push(text) + one.flush();
};
