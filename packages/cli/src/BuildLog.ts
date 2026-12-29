import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { CliExit, EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";

export const buildLog = Calls.command(
  "log",
  "Print a build's log, or stream it to the build's end with --follow",
  {
    build: Argument.String("build").pipe(Argument.withSchema(Ids.BuildId)),
    after: Flag.Int("after").pipe(
      Flag.withDescription("Return lines after this sequence number"),
      Flag.optional,
    ),
    follow: Flag.Boolean("follow").pipe(
      Flag.withAlias("f"),
      Flag.withDescription("Stream until the build ends; exit 1 unless it succeeded"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("Builds.log")(function* ({ build: buildId, after, follow }) {
    const json = yield* Settings.Json;
    const api = yield* Client.connect;
    const params = { buildId };
    let query: { readonly after?: number; readonly epoch?: string } = Option.isSome(after)
      ? { after: after.value }
      : {};
    const page = Effect.gen(function* () {
      const log = yield* api.builds.readBuildLog({ params, query });
      // Printing and moving on together: a retry neither skips nor repeats a line.
      if (json) yield* Render.jsonLine(log);
      else {
        if (log.reset) yield* Render.err("(the log starts over)");
        yield* Render.outAll(Arr.map(log.entries, ({ text }) => Render.program(text)));
      }
      query = { after: log.next, epoch: log.epoch };
      return log;
    });
    if (!follow) {
      const log = yield* page;
      if (!log.done) yield* Render.err(`(continue with --after ${log.next})`);
      return;
    }
    yield* Calls.accept({ buildId }, `resume with: alloco build log ${buildId} --follow`);
    yield* Calls.until(page, (log) => log.done);
    const { build } = yield* api.builds.getBuild({ params });
    yield* Calls.settled;
    if (!json) yield* Render.out(`== ${buildId} ${build.state} ${build.error ?? ""}`.trimEnd());
    if (build.state !== "succeeded") return yield* CliExit.make({ code: EXIT.failed });
  }),
);
