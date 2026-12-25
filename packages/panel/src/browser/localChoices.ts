import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription } from "effect/ui";

import { listen } from "./listen.ts";

interface LocalChoicesShape {
  readonly read: (key: string) => string | null;
  readonly write: (key: string, value: string) => void;
  /** The kept value, then every change to it here or in another tab. */
  readonly follow: (key: string) => Stream.Stream<string | null>;
}

/** Choices this browser remembers. A browser that refuses storage keeps them for this page. */
const inBrowser = (): LocalChoicesShape => {
  const unsaved = new Map<string, string>();
  const changes = new EventTarget();
  const read = (key: string) => {
    const kept = unsaved.get(key);
    if (kept !== undefined) return kept;
    try {
      return globalThis.localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  return {
    read,
    write: (key, value) => {
      try {
        globalThis.localStorage.setItem(key, value);
        unsaved.delete(key);
      } catch {
        unsaved.set(key, value);
      }
      changes.dispatchEvent(new Event("change"));
    },
    follow: (key) =>
      listen<string | null>((emit) => {
        const report = () => emit(read(key));
        report();
        changes.addEventListener("change", report);
        globalThis.addEventListener("storage", report);
        return () => {
          changes.removeEventListener("change", report);
          globalThis.removeEventListener("storage", report);
        };
      }).pipe(Stream.changes),
  };
};

export const LocalChoices = Context.Reference<LocalChoicesShape>("panel/LocalChoices", {
  defaultValue: inBrowser,
});

export const ReadChoice = Command.make("ReadChoice", { args: { key: Schema.String } }, ({ key }) =>
  Effect.map(LocalChoices, ({ read }) => read(key)),
);

export const KeepChoice = Command.make(
  "KeepChoice",
  { args: { key: Schema.String, value: Schema.String } },
  ({ key, value }) => Effect.map(LocalChoices, ({ write }) => write(key, value)),
);

export const followChoice = <M>(key: string, onValue: (value: string | null) => M) =>
  Subscription.make(
    `choice:${key}`,
    Stream.unwrap(Effect.map(LocalChoices, ({ follow }) => follow(key))).pipe(Stream.map(onValue)),
  );
