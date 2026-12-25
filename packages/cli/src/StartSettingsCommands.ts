import { System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Seconds from "./DurationFlags.ts";

const showSettings = Render.answer(System.RevisedStartSettings, (settings) =>
  Render.fields([
    ["max concurrent starts", String(settings.maxConcurrentStarts)],
    ["ready timeout", Seconds.format(settings.readyTimeoutSeconds)],
    ["revision", String(settings.revision)],
  ]),
);

const startsGet = Command.make("get", {}, () =>
  Calls.read((api) => api.system.getStartSettings(), showSettings),
).pipe(
  Command.withDescription(
    "Show how alloco paces the starts it makes on its own: after a reboot, a crash, or finding a server stopped that should run (node.settings)",
  ),
);

const MaxStarts = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }));

const startsSet = Command.make(
  "set",
  {
    maxConcurrentStarts: Flag.Int("max-concurrent-starts").pipe(
      Flag.withDescription(
        "How many servers start on their own at once, 1 to 64; each holds its turn until it is ready (starts a person asks for never wait)",
      ),
      Flag.mapEffect(Args.parse(MaxStarts)),
      Flag.optional,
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

export const starts = Command.make("starts").pipe(
  Command.withDescription("Read and change how many servers alloco starts at once (node.settings)"),
  Command.withSubcommands([startsGet, startsSet]),
);
