/**
 * Writes the one-time admin bootstrap code to a mode-0600 file rather than logs, rotating every
 * half-TTL (`REFRESH_EVERY`) until the first admin signs up and the file is removed.
 */
import { FileMode } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";

import { Authenticator, BOOTSTRAP_TTL_MS } from "#access/Authenticator.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

export const FILE = "bootstrap.code";
export const REFRESH_EVERY = Duration.millis(BOOTSTRAP_TTL_MS / 2);

const refresh = Effect.fn("BootstrapCode.refresh")(function* (codeFile: string) {
  const authenticator = yield* Authenticator;
  const fs = yield* FileSystem.FileSystem;
  const logger = yield* Logger;
  // Write to a fresh 0600 temp file and rename so an existing file cannot preserve looser permissions or appear empty mid-write.
  const fresh = `${codeFile}.new`;
  return yield* authenticator.createBootstrapToken.pipe(
    Effect.flatMap((code) =>
      fs
        .remove(fresh, { force: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(fresh, `${Redacted.value(code)}\n`, { mode: PRIVATE_FILE }),
          ),
        ),
    ),
    Effect.andThen(fs.rename(fresh, codeFile)),
    Effect.andThen(logger.emit("node.bootstrap", { codeFile })),
    Effect.as(true),
    Effect.catchTags({
      BootstrapAlreadyCompleted: () => Effect.as(fs.remove(codeFile, { force: true }), false),
    }),
  );
});

export const layer = (options: { readonly dataDir: string }) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const codeFile = path.join(options.dataDir, FILE);
      const pending = yield* refresh(codeFile);
      if (!pending) return;
      yield* Effect.sleep(REFRESH_EVERY).pipe(
        Effect.andThen(refresh(codeFile)),
        Loops.repeat({ while: (again) => again }),
        Effect.catchCause((cause) => Effect.logWarning("bootstrap code refresh stopped", cause)),
        Background.forkScoped,
      );
    }),
  );
