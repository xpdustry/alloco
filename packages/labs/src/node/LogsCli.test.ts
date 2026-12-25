/** `alloco recover logs`: the node's own log, read whole past a torn line, from its data directory. */
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Cli from "@alloco/server/app/Cli.ts";
import * as Standalone from "@alloco/server/system/cli/Standalone.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { ran } from "#TestOffline.ts";

const lineOf = (n: number) =>
  `{"message":"line ${n}","level":"INFO","timestamp":"${DateTime.formatIso(DateTime.makeUnsafe(n * 1000))}"}`;

describe("alloco recover logs", () => {
  it.effect("prints every whole line, oldest first, past a torn one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-logs-" });
      const dir = `${dataDir}/${LogFile.DIRECTORY}`;
      const log = LogFile.writer(dir);
      log.write(lineOf(1), 1000);
      // As a full disk leaves it, behind the writer's back.
      yield* fs.writeFileString(`${dir}/${LogFile.FILE}`, '{"lo', { flag: "a" });
      log.write(lineOf(2), 2000);
      log.write(lineOf(3), 3000);

      const all = yield* ran(Cli.run(["recover", "logs", "--data-dir", dataDir]), undefined);
      assert.strictEqual(all.code, 0, all.err);
      assert.deepStrictEqual(all.out.split("\n"), [lineOf(1), lineOf(3)]);
      const tail = yield* ran(
        Standalone.run(["recover", "logs", "--data-dir", dataDir, "--tail", "1"]),
        undefined,
      );
      assert.strictEqual(tail.out, lineOf(3));
      const none = yield* ran(
        Cli.run(["recover", "logs", "--data-dir", `${dataDir}/nope`]),
        undefined,
      );
      assert.strictEqual(none.code, 0);
      assert.strictEqual(none.out, "");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
