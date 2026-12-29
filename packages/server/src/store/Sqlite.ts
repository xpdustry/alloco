import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Effect from "effect/Effect";
import { Reactivity } from "effect/reactivity";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { StoreBusy } from "./StoreErrors.ts";

export const DATABASE = "alloco.db";

/** `bun:sqlite` blocks the event loop while it waits, so it waits briefly and `retryBusy` goes on. */
const BUSY_TIMEOUT_MILLIS = 250;

export const open = (filename: string, options: { readonly readonly: boolean }) =>
  SqliteClient.make({
    ...options,
    filename,
    busyTimeout: BUSY_TIMEOUT_MILLIS,
    // Without it, Tempo files every SQLite span under one "sqlite" node, other apps' included.
    spanAttributes: { "db.namespace": DATABASE },
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

export const retryBusy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Bounded.retry(effect, {
    while: Schema.is(StoreBusy),
    schedule: Schedule.exponential("20 millis"),
    times: 6,
  });
