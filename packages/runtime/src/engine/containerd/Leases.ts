import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { EngineFailure } from "../EngineErrors.ts";
import { Leases } from "./ContainerdMessages.ts";
import * as Grpc from "./Grpc.ts";

// Past any pull: containerd frees what a crash left leased only once it expires.
const LIFETIME = { hours: 6 } as const;
const DELETE_TIMEOUT = "5 seconds";

/** Runs `use` with a lease, which keeps what it creates from the garbage collector until it ends. */
export const withLease = <A, E, R>(
  connection: Grpc.Connection,
  operation: string,
  use: (lease: Grpc.LeaseId) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | EngineFailure, R> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const id = Grpc.LeaseId.make(`alloco-${Crypto.randomHex(16)}`);
      const now = yield* DateTime.now;
      const expires = DateTime.add(now, LIFETIME);
      const labels = { "containerd.io/gc.expire": DateTime.formatIso(expires) };
      yield* connection.call(Leases.Create, { id, labels }, { operation });
      return id;
    }),
    use,
    (id) =>
      connection.call(Leases.Delete, { id }, { operation, timeout: DELETE_TIMEOUT }).pipe(
        Bounded.retry({ times: 2, schedule: Schedule.spaced("250 millis") }),
        Effect.catch((error) =>
          Effect.logWarning("a containerd lease remains until it expires", { id, error }),
        ),
      ),
  );
