import * as NodeNet from "node:net";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * Below Linux's ephemeral range (32768–60999 by default): the kernel never hands these out for an
 * outgoing connection, so one held here stays held by whoever listened.
 */
const FIRST = 20_000;
const BLOCK = 1_000;
const BLOCKS = 12;

/** Each Vitest worker draws from its own block, so parallel files never draw the same port. */
const Worker = Config.Int("VITEST_POOL_ID").pipe(Config.withDefault(1));

// Another run on the machine starts elsewhere in the block: by process, not by chance.
let drawn = process.pid % BLOCK;

const listens = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const probe = NodeNet.createServer();
    probe.once("error", () => resume(Effect.succeed(false)));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resume(Effect.succeed(true))));
  });

/**
 * A loopback port nothing holds, for a server a test starts on it next. Not one the kernel picks:
 * a free ephemeral port is also every outgoing connection's next one, and a parallel file's client
 * took it before the server listened (EADDRINUSE).
 */
export const freePort = Effect.gen(function* () {
  const worker = yield* Effect.orDie(Worker);
  const start = FIRST + ((Math.max(1, worker) - 1) % BLOCKS) * BLOCK;
  for (let tried = 0; tried < BLOCK; tried++) {
    const port = start + (drawn++ % BLOCK);
    if (yield* listens(port)) return port;
  }
  return yield* Effect.die(`no loopback port free in ${start}-${start + BLOCK - 1}`);
});
