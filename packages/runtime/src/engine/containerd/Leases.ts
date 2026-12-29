import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { EngineFailure } from "../EngineErrors.ts";
import { Leases } from "./ContainerdMessages.ts";
import { type Connection, LeaseId } from "./Grpc.ts";

// Past any pull: containerd frees what a crash left leased only once it expires.
const LIFETIME = { hours: 6 } as const;

/** Runs `use` with a lease, which keeps what it creates from the garbage collector until it ends. */
export const withLease = <A, E, R>(
  { call }: Pick<Connection, "call">,
  operation: string,
  use: (lease: LeaseId) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | EngineFailure, R> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const id = LeaseId.make(`alloco-${Crypto.randomHex(16)}`);
      const expires = yield* Effect.map(DateTime.now, DateTime.add(LIFETIME));
      const labels = { "containerd.io/gc.expire": DateTime.formatIso(expires) };
      yield* call(Leases.Create, { id, labels }, { operation });
      return id;
    }),
    use,
    (id) =>
      call(Leases.Delete, { id }, { operation, timeout: "5 seconds" }).pipe(
        Bounded.retry({ times: 2, schedule: Schedule.spaced("250 millis") }),
        Effect.catch((error) =>
          Effect.logWarning("a containerd lease remains until it expires", { id, error }),
        ),
      ),
  );
