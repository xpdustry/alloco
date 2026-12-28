import { System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Seconds from "./DurationFlags.ts";

const showSettings = Render.fieldsAnswer(System.RevisedStartSettings, (settings) => [
  ["max concurrent starts", String(settings.maxConcurrentStarts)],
  ["ready timeout", Seconds.format(settings.readyTimeoutSeconds)],
  ["revision", String(settings.revision)],
]);

const startsGet = Res.readCmd(
  "get",
  "Show how alloco paces the starts it makes on its own: after a reboot, a crash, or finding a server stopped that should run (node.settings)",
  {},
  (api) => api.system.getStartSettings(),
  showSettings,
);

const startsSet = Command.make(
  "set",
  {
    maxConcurrentStarts: Args.intRange(
      "max-concurrent-starts",
      { minimum: 1, maximum: 64 },
      "How many servers start on their own at once, 1 to 64; each holds its turn until it is ready (starts a person asks for never wait)",
    ),
    readyTimeout: Seconds.flag(
      "ready-timeout",
      "How long a start may take to become ready once it has its turn, unless the server's own readiness says otherwise; after that the next server gets its turn and the ones after it start anyway, with an alert",
      { min: 5, max: 3600 },
    ).pipe(Flag.optional),
    revision: Args.revision,
  },
  ({ maxConcurrentStarts, readyTimeout, revision }) =>
    Effect.gen(function* () {
      if (Option.isNone(maxConcurrentStarts) && Option.isNone(readyTimeout)) {
        return yield* usage("pass at least one of --max-concurrent-starts or --ready-timeout");
      }
      const api = yield* Client.connect;
      const current = yield* Calls.call(api.system.getStartSettings());
      const saved = yield* Calls.call(
        api.system.updateStartSettings({
          payload: {
            maxConcurrentStarts: Option.getOrElse(
              maxConcurrentStarts,
              () => current.maxConcurrentStarts,
            ),
            readyTimeoutSeconds: Option.getOrElse(readyTimeout, () => current.readyTimeoutSeconds),
            revision: Option.getOrElse(revision, () => current.revision),
          },
        }),
      );
      yield* showSettings(saved);
    }),
).pipe(
  Command.withDescription(
    "Change how alloco paces its own starts; unset flags keep their value, and without --revision the current one is read first (node.settings)",
  ),
);

export const starts = Res.group(
  "starts",
  "Read and change how many servers alloco starts at once (node.settings)",
  [startsGet, startsSet],
);
