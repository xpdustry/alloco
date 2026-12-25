import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A browser that refuses storage cannot keep a draft across a reload. */
export const attempt = <A>(run: () => A, otherwise: A) =>
  Effect.try({ try: run, catch: () => otherwise }).pipe(Effect.orElseSucceed(() => otherwise));

/** Drafts that survive a reload or signing in again. */
export const draftsOf = <A, I>(schema: Schema.Codec<A, I>) => {
  const text = Schema.fromJsonString(schema);
  const decode = Schema.decodeUnknownOption(text);
  const encode = Schema.encodeOption(text);
  const write = (key: string, draft: A | null) => {
    const store = globalThis.sessionStorage;
    const kept = draft === null ? null : Option.getOrNull(encode(draft));
    if (kept === null) store.removeItem(key);
    else store.setItem(key, kept);
  };
  return {
    write,
    read: (key: string) =>
      attempt(() => Option.getOrNull(decode(globalThis.sessionStorage.getItem(key))), null),
    keep: (key: string, draft: A | null) => attempt(() => write(key, draft), undefined),
  };
};
