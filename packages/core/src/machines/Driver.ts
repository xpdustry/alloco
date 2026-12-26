/**
 * The only writer of a machine's state. One step reads the stored state, asks its question, plans
 * the move and stores it, compared against the revision it was planned from. Nothing is kept in
 * memory between steps, so a step after a crash is a step like any other.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Machine from "./Machine.ts";

/** What a stored state looks like. `holder` is the epoch of the process that wrote it. */
export interface Stored {
  readonly revision: number;
  readonly holder: number;
  readonly state: unknown;
}

/** A state as a reader finds it. A write can be visible before it survives a power cut. */
export interface Found extends Stored {
  /**
   * `true` only for a fact the writer made after its own sync succeeded. A sync by anyone else
   * proves nothing: after one that failed, the next one succeeds although the write is lost.
   */
  readonly durable: boolean;
}

/**
 * Where states are kept. A failure of any call means "cannot tell": the driver reads again and
 * never takes it for stored or for refused.
 */
export interface Storage<E> {
  readonly read: (id: string) => Effect.Effect<Option.Option<Found>, E>;
  /**
   * Writes `next` in full, only over revision `expected`, `null` for no state yet, and answers
   * once it survives a power cut. `false`: the revision was another. `next` may be the state
   * that is there, written again to make it durable.
   */
  readonly write: (id: string, expected: number | null, next: Stored) => Effect.Effect<boolean, E>;
}

class Unanswered extends Schema.TaggedError<Unanswered>()("StorageUnanswered", {
  detail: Schema.String,
}) {}

const unanswered = <A, E>(call: Effect.Effect<A, E>): Effect.Effect<A, Unanswered> =>
  Effect.catchCause(call, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(Unanswered.make({ detail: Cause.pretty(cause) })),
  );

/** A storage only this module can write to. */
class Store {
  readonly #storage: Storage<Unanswered>;
  constructor(storage: Storage<Unanswered>) {
    this.#storage = storage;
  }
  static open(store: Store) {
    return store.#storage;
  }
}

export const store = <E>(storage: Storage<E>) =>
  new Store({
    read: (id) => unanswered(storage.read(id)),
    write: (id, expected, next) => unanswered(storage.write(id, expected, next)),
  });

/**
 * What an ask or an act carries to the outside: which machine, at which revision, written by
 * which holder. Whatever can compare refuses an older one than it has seen.
 */
export interface Ticket {
  readonly machine: string;
  readonly id: string;
  readonly holder: number;
  readonly revision: number;
}

export class Stopped extends Schema.TaggedError<Stopped>()("MachineStopped", {
  machine: Schema.String,
  id: Schema.String,
  /**
   * `absent`: no state is stored, which says nothing about whether one should be. `store`: the
   * storage cannot tell what it has. `superseded`: a newer holder wrote the state. `unconfirmed`:
   * the state may not survive a power cut yet, so a reader must not act on it.
   */
  reason: Schema.Literals(["absent", "store", "superseded", "unconfirmed"]),
  detail: Schema.String,
}) {
  override get message() {
    return `${this.machine} ${this.id} stopped (${this.reason}): ${this.detail}`;
  }
}

export type Step<State> =
  | { readonly _tag: "Moved"; readonly from: State; readonly state: State; readonly event: string }
  | {
      readonly _tag: "Stayed";
      readonly state: State;
      readonly event: string;
      readonly reason: string;
      readonly again: Duration.Duration;
    }
  /** The state changed while the question was out: its answer was about an earlier one. */
  | { readonly _tag: "Late"; readonly event: string }
  | { readonly _tag: "Waiting"; readonly state: State }
  | { readonly _tag: "Final"; readonly state: State };

type Asking<M extends Machine.Untyped> = {
  readonly [K in keyof Machine.StatesOf<M>]: Machine.StatesOf<M>[K] extends {
    readonly asks: Machine.Question;
  }
    ? K
    : never;
}[keyof Machine.StatesOf<M>];

/**
 * How each asking state gets its answer. A failure, a defect or no answer in time becomes
 * `Unknown` in the driver, so a handler has nothing to catch.
 */
export type Work<M extends Machine.Untyped, E, R> = {
  readonly [K in Asking<M>]: (
    state: Machine.StateOf<Machine.StatesOf<M>, K>,
    ticket: Ticket,
  ) => Effect.Effect<
    Machine.AnswerOf<Machine.StatesOf<M>[K] extends { readonly asks: infer Q } ? Q : never>,
    E,
    R
  >;
};

/** What the handlers of `W` fail with and need. */
type Outside<W> = W[keyof W] extends (
  state: never,
  ticket: Ticket,
) => Effect.Effect<infer _A, infer E, infer R>
  ? { readonly error: E; readonly needs: R }
  : never;

interface Options<M extends Machine.Untyped, W extends Work<M, unknown, unknown>> {
  readonly store: Store;
  /** The epoch of this process. A state written by a higher one stops this driver. */
  readonly holder: number;
  readonly work: W;
}

interface Driving<State, Initial, Signal, R> {
  /** Stores the first state, unless one is stored already: then that one is the state. */
  readonly start: (id: string, initial: Initial) => Effect.Effect<State, Stopped>;
  readonly step: (id: string) => Effect.Effect<Step<State>, Stopped, R>;
  /** A signal is about now: when the state changes under it, it is planned again on the new one. */
  readonly send: (id: string, signal: Signal) => Effect.Effect<State, Stopped>;
  /** Steps until the machine is final or waits for a signal. */
  readonly run: (id: string) => Effect.Effect<State, Stopped, R>;
  /** The state, if it survives a power cut: what anyone else who acts on it must read. */
  readonly read: (id: string) => Effect.Effect<State, Stopped>;
}

export type Driver<M extends Machine.Untyped, R> = Driving<
  Machine.State<M>,
  Machine.Initial<M>,
  Machine.Signal<M>,
  R
>;

type State = Machine.Tagged;
export type Handler<E, R> = (state: State, ticket: Ticket) => Effect.Effect<State, E, R>;

/** How often a signal or a confirmation starts over on a state that changed under it. */
const TRIES = 8;

/**
 * The driver of a machine whose types are gone, with its handlers by the name of their state.
 * The test world steps with it. Everything else uses `make`, which checks the handlers.
 */
export const untyped = <E, R>(
  machine: Machine.Untyped,
  held: Store,
  holder: number,
  work: Readonly<Record<string, Handler<E, R>>>,
): Driving<State, object, State, R> => {
  const storage = Store.open(held);

  const stopped = (id: string, reason: Stopped["reason"], detail: string) =>
    Stopped.make({ machine: machine.id, id, reason, detail });

  const reading = (id: string) =>
    Effect.catchTags(storage.read(id), {
      StorageUnanswered: ({ detail }) => stopped(id, "store", detail),
    });

  const writing = (id: string, expected: number | null, next: Stored) =>
    Effect.catchTags(storage.write(id, expected, next), {
      StorageUnanswered: ({ detail }) => stopped(id, "store", `the write did not land: ${detail}`),
    });

  /**
   * What is stored, once it survives a power cut. A state that is only visible is written again
   * in full: nothing else proves it, and nobody may act on one that can be taken back.
   */
  const confirmed = Effect.fnUntraced(function* (id: string) {
    for (let tries = 0; tries < TRIES; tries++) {
      const seen = yield* reading(id);
      if (Option.isNone(seen) || seen.value.durable) return seen;
      const { revision, holder: writer, state } = seen.value;
      if (yield* writing(id, revision, { revision, holder: writer, state })) return seen;
    }
    return yield* stopped(id, "store", `the state changed ${TRIES} times while it was confirmed`);
  });

  const decoded = Effect.fnUntraced(function* (id: string, found: Option.Option<Stored>) {
    if (Option.isNone(found)) return yield* stopped(id, "absent", "no state is stored");
    const row = found.value;
    if (row.holder > holder) {
      return yield* stopped(id, "superseded", `holder ${row.holder} wrote it, this is ${holder}`);
    }
    const state = yield* Effect.orDie(machine.decode(row.state));
    return { row, state };
  });

  const current = (id: string) => Effect.flatMap(confirmed(id), (found) => decoded(id, found));

  /** Stores `next` over `revision`. A write that cannot tell is settled by what a read finds. */
  const put = Effect.fnUntraced(function* (id: string, revision: number | null, next: State) {
    const written: Stored = {
      revision: revision === null ? 0 : revision + 1,
      holder,
      state: yield* Effect.orDie(machine.encode(next)),
    };
    const answer = yield* Effect.result(storage.write(id, revision, written));
    if (answer._tag === "Success") return answer.success;
    const found = yield* confirmed(id);
    const now = Option.getOrUndefined(found);
    if ((now?.revision ?? null) === revision) {
      return yield* stopped(id, "store", `the write did not land: ${answer.failure.detail}`);
    }
    // Another writer may have reached the same revision meanwhile: only the same state is ours.
    return (
      now?.revision === written.revision &&
      now.holder === holder &&
      Equal.equals(now.state, written.state)
    );
  });

  const commit = Effect.fnUntraced(function* (
    id: string,
    revision: number,
    state: State,
    event: Machine.Happened,
  ) {
    const planned = yield* machine.plan(state, event);
    if (planned._tag === "Stayed") return { ...planned, state };
    const landed = yield* put(id, revision, planned.next);
    return landed ? { _tag: "Moved" as const, state: planned.next } : { _tag: "Late" as const };
  });

  /** Asks `state`'s question. Only an answer the handler gave is one: the rest is `Unknown`. */
  const ask = Effect.fnUntraced(function* (state: State, asked: Machine.Question, ticket: Ticket) {
    const handler = work[state._tag];
    if (handler === undefined)
      return yield* Effect.die(`${machine.id} cannot ask in ${state._tag}`);
    const answer = yield* Effect.exit(
      handler(state, ticket).pipe(Effect.timeoutOption(asked.within)),
    );
    const at = yield* Clock.currentTimeMillis;
    const unknown = (why: string): Machine.Happened => ({ _tag: "Unknown", why, at });
    if (Exit.isFailure(answer)) {
      if (Cause.hasInterruptsOnly(answer.cause)) return yield* Effect.interrupt;
      return unknown(Cause.pretty(answer.cause));
    }
    return Option.match(answer.value, {
      onNone: () =>
        unknown(`no answer within ${Duration.format(Duration.fromInputUnsafe(asked.within))}`),
      onSome: (given): Machine.Happened => ({ ...given, at }),
    });
  });

  const step = Effect.fn("Machine.step")(function* (
    id: string,
  ): Effect.fn.Return<Step<State>, Stopped, R> {
    const { row, state } = yield* current(id);
    const spec = machine.table.states[state._tag];
    if (spec === undefined) return yield* Effect.die(`${machine.id} has no state ${state._tag}`);
    if ("final" in spec) return { _tag: "Final", state };
    if ("waits" in spec) return { _tag: "Waiting", state };
    const until = spec.until === undefined ? null : state[spec.until];
    const ticket: Ticket = { machine: machine.id, id, holder, revision: row.revision };
    const now = yield* Clock.currentTimeMillis;
    const event: Machine.Happened =
      typeof until === "number" && until <= now
        ? { _tag: "Deadline", at: now }
        : yield* ask(state, spec.asks, ticket);
    const done = yield* commit(id, row.revision, state, event);
    yield* Effect.annotateCurrentSpan({
      machine: machine.id,
      state: state._tag,
      event: event._tag,
    });
    switch (done._tag) {
      case "Moved":
        return { _tag: "Moved", from: state, state: done.state, event: event._tag };
      case "Late":
        return { _tag: "Late", event: event._tag };
      case "Stayed":
        return {
          _tag: "Stayed",
          state,
          event: event._tag,
          reason: done.reason,
          again: Duration.fromInputUnsafe(spec.asks.again),
        };
    }
  });

  const start = Effect.fn("Machine.start")(function* (id: string, initial: object) {
    const first: State = { ...initial, _tag: machine.table.initial };
    if (yield* put(id, null, first)) return first;
    const { state } = yield* current(id);
    return state;
  });

  const send = Effect.fn("Machine.send")(function* (id: string, signal: State) {
    for (let tries = 0; tries < TRIES; tries++) {
      const { row, state } = yield* current(id);
      const at = yield* Clock.currentTimeMillis;
      const done = yield* commit(id, row.revision, state, { ...signal, at });
      if (done._tag !== "Late") return done.state;
    }
    return yield* stopped(id, "store", `the state changed ${TRIES} times under a signal`);
  });

  const run = Effect.fn("Machine.run")(function* (id: string) {
    // oxlint-disable-next-line alloco/no-span-around-loop -- one lifecycle, which ends: this span is its trace.
    while (true) {
      const done = yield* step(id);
      if (done._tag === "Final" || done._tag === "Waiting") return done.state;
      if (done._tag === "Stayed") yield* Effect.sleep(done.again);
    }
  });

  const read = Effect.fn("Machine.read")(function* (id: string) {
    const seen = yield* reading(id);
    if (Option.isSome(seen) && !seen.value.durable) {
      return yield* stopped(id, "unconfirmed", "the state may not survive a power cut yet");
    }
    const { state } = yield* decoded(id, seen);
    return state;
  });

  return { start, step, send, run, read };
};

export const make = <M extends Machine.Untyped, const W extends Work<M, unknown, unknown>>(
  machine: M,
  options: Options<M, W>,
): Driver<M, Outside<W>["needs"]> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- where the states get their types back: the driver moves them by name, and what it stores and returns was built by the machine's table, which `Machine.define` typed.
  untyped(
    machine,
    options.store,
    options.holder,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- the handlers are looked up by the name of the state: `Work` has checked that each takes that state and gives an answer of its question.
    options.work as unknown as Readonly<
      Record<string, Handler<Outside<W>["error"], Outside<W>["needs"]>>
    >,
  ) as unknown as Driver<M, Outside<W>["needs"]>;
