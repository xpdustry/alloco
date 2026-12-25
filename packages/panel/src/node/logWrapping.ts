import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/ui";

import { listen } from "../browser/listen.ts";

const KEY = "alloco_console_wrap";

interface LogWrappingShape {
  readonly current: Stream.Stream<boolean>;
  readonly save: (wrap: boolean) => Effect.Effect<void>;
}

const wrappingOf = (window: Window): LogWrappingShape => ({
  current: Stream.concat(
    Stream.fromEffect(
      Effect.try({
        try: () => window.localStorage.getItem(KEY) === "on",
        catch: () => "storage is off" as const,
      }).pipe(Effect.orElseSucceed(() => false)),
    ),
    listen<boolean>((emit) => {
      const onStorage = ({ key, newValue }: StorageEvent) => {
        if (key === KEY || key === null) emit(newValue === "on");
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    }),
  ),
  save: (wrap) =>
    Effect.try({
      try: () => window.localStorage.setItem(KEY, wrap ? "on" : "off"),
      catch: () => "storage is off" as const,
    }).pipe(Effect.ignore),
});

export const LogWrapping = Context.Reference<LogWrappingShape>("panel/LogWrapping", {
  defaultValue: () => wrappingOf(globalThis.window),
});

export class SaveLogWrapping extends Command.Service<SaveLogWrapping>()("panel/SaveLogWrapping", {
  args: { wrap: Schema.Boolean },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = SaveLogWrapping.toLayer(
    Effect.map(
      LogWrapping,
      ({ save }) =>
        ({ wrap }) =>
          save(wrap),
    ),
  );
}
