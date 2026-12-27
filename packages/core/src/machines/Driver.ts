/**
 * The only writer of a machine's state. One step reads the stored record, takes it for this
 * driver, asks the state's question, plans the move and stores it over exactly the record it was
 * planned from. Nothing but pacing is kept in memory between steps, so a step after a crash is a
 * step like any other.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import * as Attached from "../fibers/Attached.ts";
import * as Spans from "../fibers/Spans.ts";
import type * as Machine from "./Machine.ts";

/** A machine's record as storage keeps it. */
export interface Stored {
  /** One more with every write. */
  readonly revision: number;
  /** The name of this write, unlike any other: what the next write replaces. */
  readonly write: string;
  /** The epoch of the process that owns the record, and the name of its driver. Only it asks. */
  readonly holder: number;
  readonly owner: string;
  /** How many moves led here: the name of what this state asks, the same when it asks again. */
  readonly moves: number;
  readonly state: unknown;
}

/** A record as a reader finds it. A write can be visible before it survives a power cut. */
export interface Found extends Stored {
  /**
   * `true` only for a fact the writer made after its own sync succeeded. A sync by anyone else
   * proves nothing: after one that failed, the next one succeeds although the write is lost.
   */
  readonly durable: boolean;
}

/** One write: all of it or nothing. */
export interface Proposal {
  readonly id: string;
  /** The `write` of the record it replaces, `null` when there is none yet. */
  readonly expected: string | null;
  readonly next: Stored;
  /**
   * What made it. Storage that keeps other rows in step with the state changes them in the same
   * transaction, by this. `Claimed`: the state is the same, another driver owns it.
   */
  readonly cause:
    | { readonly _tag: "Started" }
    /** `branch` names the state it left, the event and the answer of the cell that applied. */
    | { readonly _tag: "Moved"; readonly from: unknown; readonly branch: string }
    | { readonly _tag: "Claimed" };
}

/**
 * Where records are kept. A failure of any call means "cannot tell": the driver reads again and
 * never takes it for stored or for refused. A call that failed has either landed or never will:
 * nothing of it is still under way when it returns. A file on this host can promise that. A store
 * that answers late cannot, and needs more than this driver does.
 */
export interface Storage<E> {
  readonly read: (id: string) => Effect.Effect<Option.Option<Found>, E>;
  /**
   * Applies the proposal when the record is still the write it expects, and answers once it
   * survives a power cut. `false`: the record is another, and nothing was written.
   */
  readonly apply: (proposal: Proposal) => Effect.Effect<boolean, E>;
  /**
   * Writes `record` again in full when it is still the record, and answers once it survives a
   * power cut. Nothing else changes: what its proposal did to other rows is not done again.
   */
  readonly confirm: (id: string, record: Stored) => Effect.Effect<boolean, E>;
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
    apply: (proposal) => unanswered(storage.apply(proposal)),
    confirm: (id, record) => unanswered(storage.confirm(id, record)),
  });

/**
 * What an ask carries to the outside. `act` names what the state asks: it is the same when the
 * state asks again, after a crash too, so the outside can tell a repeat from a new act. `holder`
 * and `revision` order the asks of a record: a driver stores that it owns the record before it
 * asks, so no two drivers ask with the same pair, and whatever can compare refuses a lower pair
 * than it has seen.
 */
export interface Ticket {
  readonly machine: string;
  readonly id: string;
  readonly act: number;
  readonly holder: number;
  readonly revision: number;
}

export class Stopped extends Schema.TaggedError<Stopped>()("MachineStopped", {
  machine: Schema.String,
  id: Schema.String,
  /**
   * `absent`: no record is stored, which says nothing about whether one should be. `store`: the
   * storage cannot tell what it has, and a write that was under way may or may not have landed.
   * `superseded`: another driver owns the record. `unconfirmed`: the record may not survive a
   * power cut yet, so a reader must not act on it. `format`: another release wrote it, in a format
   * this one cannot read. Nothing is wrong with it.
   */
  reason: Schema.Literals(["absent", "store", "superseded", "unconfirmed", "format"]),
  detail: Schema.String,
}) {
  override get message() {
    return `${this.machine} ${this.id} stopped (${this.reason}): ${this.detail}`;
  }
}

export type Step<State> =
  | {
      readonly _tag: "Moved";
      readonly from: State;
      readonly state: State;
      readonly event: string;
      readonly branch: string;
    }
  | {
      readonly _tag: "Stayed";
      readonly state: State;
      readonly event: string;
      readonly reason: string;
      readonly branch: string;
    }
  /** The record changed while the step was under way: what it found out was about an earlier one. */
  | { readonly _tag: "Late"; readonly event: string }
  /** The state asked less than its question's `again` ago: `until` is the time of the next look. */
  | { readonly _tag: "Early"; readonly state: State; readonly until: number }
  /** Nothing happens until a signal. `waits` says whose, and the state what they have to do. */
  | { readonly _tag: "Waiting"; readonly state: State; readonly waits: string }
  | { readonly _tag: "Final"; readonly state: State };

type Blocked<State> = Extract<Step<State>, { readonly _tag: "Final" | "Waiting" }>;

type Asking<M extends Machine.Untyped> = {
  readonly [K in keyof Machine.StatesOf<M>]: Machine.StatesOf<M>[K] extends {
    readonly asks: Machine.Question;
  }
    ? K
    : never;
}[keyof Machine.StatesOf<M>];

/**
 * How each asking state gets its answer. A failure, a defect or no answer in time becomes
 * `Unknown` in the driver, so a handler has nothing to catch. The driver interrupts a handler
 * whose time is over and waits until it has ended. What a handler leaves running behind it is
 * still unknown then: the state that `Unknown` moves to has to find out.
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
  /**
   * The epoch of this process, higher at every start. A driver with a lower one stops when it
   * meets a record of this one.
   */
  readonly holder: number;
  readonly work: W;
}

interface Driving<State, Initial, Signal, R> {
  /**
   * Stores the first state. A record that is there stays, and its state is returned, unless its
   * machine has ended and `replaces` says that this start takes its place.
   */
  readonly start: (
    id: string,
    initial: Initial,
    replaces?: (ended: State) => boolean,
  ) => Effect.Effect<State, Stopped>;
  /** One step. Two at once on one record are a defect. */
  readonly step: (id: string) => Effect.Effect<Step<State>, Stopped, R>;
  /**
   * A signal is about now: when another write takes the place of its move, it is planned again on
   * the new state. When the storage cannot tell whether its move landed, it fails with `store`
   * and is not planned again: it may have been applied. A signal that must count once says so in
   * its own data, and the table refuses the repeat.
   */
  readonly send: (id: string, signal: Signal) => Effect.Effect<State, Stopped>;
  /**
   * Steps until the machine is final or waits for a signal, and returns that step. Whoever calls
   * it holds the lock of the record for as long: it is not for a signal sent meanwhile.
   */
  readonly runUntilBlocked: (id: string) => Effect.Effect<Blocked<State>, Stopped, R>;
  /** The state, if it survives a power cut: what anyone else who acts on it must read. */
  readonly read: (id: string) => Effect.Effect<State, Stopped>;
  /** The time as the driver reads it for every event: what a first state counts its time from. */
  readonly now: Effect.Effect<number>;
}

export type Driver<M extends Machine.Untyped, R> = Driving<
  Machine.State<M>,
  Machine.Initial<M>,
  Machine.Signal<M>,
  R
>;

type State = Machine.Tagged;
export type Handler<E, R> = (state: State, ticket: Ticket) => Effect.Effect<State, E, R>;

/** How often a signal or a confirmation starts over on a record that changed under it. */
const TRIES = 8;

type Answer =
  | { readonly _tag: "Answered"; readonly answer: State }
  | { readonly _tag: "Silent" }
  | { readonly _tag: "Failed"; readonly why: string };

const millis = (input: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(input));

/**
 * The driver of a machine whose types are gone, with its handlers by the name of their state.
 * The test world steps with it. Everything else uses `make`, which checks the handlers.
 */
export const untyped = Effect.fnUntraced(function* <E, R>(
  machine: Machine.Untyped,
  held: Store,
  epoch: number,
  work: Readonly<Record<string, Handler<E, R>>>,
) {
  const storage = Store.open(held);
  const nonce = yield* Random.nextIntBetween(0, Number.MAX_SAFE_INTEGER);
  const self = `${epoch}.${nonce.toString(36)}`;
  let writes = 0;
  const named = () => `${self}.${(writes += 1)}`;

  // The wall clock when the driver is made, and from then on a clock that never goes back.
  const wall = yield* Clock.currentTimeMillis;
  const since = yield* Clock.monotonicTimeNanos;
  const now = Effect.map(
    Clock.monotonicTimeNanos,
    (nanos) => wall + Number((nanos - since) / 1_000_000n),
  );

  /** The records this driver took. One that another driver took since is not taken back. */
  const mine = new Set<string>();
  /** The records a step is under way on. */
  const busy = new Set<string>();
  type LastLook = { readonly at: number; readonly expired: boolean };
  const looked = new Map<string, Map<string, LastLook>>();

  const stopped = (id: string, reason: Stopped["reason"], detail: string) =>
    Stopped.make({ machine: machine.id, id, reason, detail });

  const answered =
    (id: string, what: string) =>
    <A>(call: Effect.Effect<A, Unanswered>) =>
      Effect.catchTags(call, {
        StorageUnanswered: ({ detail }) => stopped(id, "store", `${what}: ${detail}`),
      });

  const reading = (id: string) => storage.read(id).pipe(answered(id, "the read got no answer"));

  /**
   * What is stored, once it survives a power cut. A record that is only visible is written again
   * in full: nothing else proves it, and nobody may act on one that can be taken back.
   */
  const confirmed = Effect.fnUntraced(function* (id: string) {
    for (let tries = 0; tries < TRIES; tries++) {
      const seen = yield* reading(id);
      if (Option.isNone(seen) || seen.value.durable) return seen;
      const { revision, write, holder, owner, moves, state } = seen.value;
      const kept = yield* storage
        .confirm(id, { revision, write, holder, owner, moves, state })
        .pipe(answered(id, "the record could not be made to last"));
      if (kept) return seen;
    }
    return yield* stopped(id, "store", `the record changed ${TRIES} times while it was confirmed`);
  });

  const decoded = Effect.fnUntraced(function* (id: string, found: Option.Option<Stored>) {
    if (Option.isNone(found)) return yield* stopped(id, "absent", "no record is stored");
    const row = found.value;
    if (row.holder > epoch) {
      return yield* stopped(id, "superseded", `holder ${row.holder} owns it, this is ${epoch}`);
    }
    if (row.owner !== self && mine.has(id)) {
      return yield* stopped(id, "superseded", `${row.owner} took it from ${self}`);
    }
    const state = yield* machine.decode(row.state).pipe(
      Effect.catchTags({
        MachineOtherFormat: ({ message }) => stopped(id, "format", message),
        SchemaError: Effect.die,
      }),
    );
    return { row, state };
  });

  const current = (id: string) => Effect.flatMap(confirmed(id), (found) => decoded(id, found));

  /**
   * Applies `proposal`: `false` when another write took its place. A write without an answer is
   * settled by its name alone, which no other write has. When that cannot tell, it stops.
   */
  const put = Effect.fnUntraced(function* (proposal: Proposal) {
    const { id, expected, next } = proposal;
    const answer = yield* Effect.result(storage.apply(proposal));
    if (answer._tag === "Success") return answer.success;
    const found = yield* confirmed(id);
    const now = Option.getOrUndefined(found);
    if (now?.write === next.write) return true;
    if ((now?.write ?? null) === expected) {
      return yield* stopped(id, "store", `the write did not land: ${answer.failure.detail}`);
    }
    // One write was stored since. It is not this one, so this one never will be.
    if (now?.revision === next.revision) return false;
    return yield* stopped(
      id,
      "store",
      `a write got no answer and others followed: it may have been applied. ${answer.failure.detail}`,
    );
  });

  const commit = Effect.fnUntraced(function* (
    id: string,
    row: Stored,
    state: State,
    event: Machine.Happened,
  ) {
    const planned = yield* machine.plan(state, event);
    if (planned._tag === "Stayed") return planned;
    const landed = yield* put({
      id,
      expected: row.write,
      next: {
        revision: row.revision + 1,
        write: named(),
        holder: row.holder,
        owner: row.owner,
        moves: row.moves + 1,
        state: yield* Effect.orDie(machine.encode(planned.next)),
      },
      cause: { _tag: "Moved", from: row.state, branch: planned.branch },
    });
    return landed ? planned : ({ _tag: "Late" } as const);
  });

  /** Stores that this driver owns the record, before it asks anything for it. */
  const claim = Effect.fnUntraced(function* (id: string, row: Stored, state: State) {
    if (row.owner === self) {
      mine.add(id);
      return row;
    }
    const next: Stored = {
      revision: row.revision + 1,
      write: named(),
      holder: epoch,
      owner: self,
      moves: row.moves,
      // In the format of this release: a handler may act on what a step from an older one gave.
      state: yield* Effect.orDie(machine.encode(state)),
    };
    const landed = yield* put({ id, expected: row.write, next, cause: { _tag: "Claimed" } });
    if (!landed) return undefined;
    mine.add(id);
    return next;
  });

  /**
   * Asks until an answer or `within`, and returns once the handler has ended. Only an answer the
   * handler gave is one. The handler runs in a fiber of its own: what ends it is never taken for
   * an interruption of the driver, and the other way round.
   */
  const ask = Effect.fnUntraced(function* (state: State, ticket: Ticket, within: number) {
    const handler = work[state._tag];
    if (handler === undefined) {
      return yield* Effect.die(`${machine.id} cannot ask in ${state._tag}`);
    }
    return yield* Attached.during(
      Effect.suspend(() => handler(state, ticket)),
      (asking) =>
        Fiber.await(asking).pipe(
          Effect.timeoutOption(Duration.millis(within)),
          Effect.map(
            Option.match({
              onNone: (): Answer => ({ _tag: "Silent" }),
              onSome: (exit): Answer =>
                Exit.isSuccess(exit)
                  ? { _tag: "Answered", answer: exit.value }
                  : { _tag: "Failed", why: Cause.pretty(exit.cause) },
            }),
          ),
        ),
    );
  });

  /**
   * The event of this step. A step that begins at the deadline or after it gives `Deadline` and
   * asks nothing. One that began before it asks, for as long as its question gives one look, and
   * gives what the ask gave: the last look before the deadline counts, whenever it ends. The time
   * is read here, after the record was taken: taking it is a write, which can be slow.
   */
  const look = Effect.fnUntraced(function* (
    state: State,
    ticket: Ticket,
    question: Machine.Question,
    deadline: number,
  ) {
    const began = yield* now;
    if (began >= deadline) return { _tag: "Deadline", at: began } satisfies Machine.Happened;
    const within = millis(question.within);
    const answer = yield* ask(state, ticket, within);
    const at = yield* now;
    if (answer._tag === "Answered") return { ...answer.answer, at } satisfies Machine.Happened;
    const why =
      answer._tag === "Failed"
        ? answer.why
        : `no answer within ${Duration.format(Duration.millis(within))}`;
    return { _tag: "Unknown", why, at } satisfies Machine.Happened;
  });

  const stepping = Effect.fnUntraced(function* (
    id: string,
  ): Effect.fn.Return<Step<State>, Stopped, R> {
    const { row, state } = yield* current(id);
    const spec = machine.table.states[state._tag];
    if (spec === undefined) return yield* Effect.die(`${machine.id} has no state ${state._tag}`);
    if (spec.asks === undefined) {
      looked.delete(id);
      return spec.final === true
        ? { _tag: "Final", state }
        : { _tag: "Waiting", state, waits: spec.waits ?? "" };
    }
    const until = spec.until === undefined ? undefined : state[spec.until];
    const deadline = typeof until === "number" ? until : Number.POSITIVE_INFINITY;
    const times = looked.get(id) ?? new Map<string, LastLook>();
    const last = times.get(state._tag);
    if (last !== undefined) {
      const retry = last.at + Math.max(1, millis(spec.asks.again));
      const next = last.expired ? retry : Math.min(retry, deadline);
      if ((yield* now) < next) return { _tag: "Early", state, until: next };
    }

    const owned = yield* claim(id, row, state);
    if (owned === undefined) return { _tag: "Late", event: "claim" };
    const ticket: Ticket = {
      machine: machine.id,
      id,
      act: owned.moves,
      holder: epoch,
      revision: owned.revision,
    };
    const event = yield* look(state, ticket, spec.asks, deadline);
    times.set(state._tag, { at: event.at, expired: event._tag === "Deadline" });
    looked.set(id, times);
    yield* Effect.annotateCurrentSpan({
      machine: machine.id,
      state: state._tag,
      event: event._tag,
    });
    const done = yield* commit(id, owned, state, event);
    if (done._tag === "Late") return { _tag: "Late", event: event._tag };
    if (done._tag === "Moved") {
      return {
        _tag: "Moved",
        from: state,
        state: done.next,
        event: event._tag,
        branch: done.branch,
      };
    }
    // Nothing is written for a stay, so nothing has compared the record: it does so here.
    const seen = yield* reading(id);
    if (Option.getOrUndefined(seen)?.write !== owned.write) {
      return { _tag: "Late", event: event._tag };
    }
    return {
      _tag: "Stayed",
      state,
      event: event._tag,
      reason: done.reason,
      branch: done.branch,
    };
  });

  const step = Effect.fn("Machine.step")(function* (id: string) {
    if (busy.has(id)) return yield* Effect.die(`${machine.id} ${id} is stepped twice at once`);
    busy.add(id);
    return yield* Effect.ensuring(
      stepping(id),
      Effect.sync(() => busy.delete(id)),
    );
  });

  const start = Effect.fn("Machine.start")(function* (
    id: string,
    initial: object,
    replaces?: (ended: State) => boolean,
  ) {
    const found = yield* confirmed(id);
    const before = Option.getOrUndefined(found);
    if (before !== undefined) {
      const there = yield* decoded(id, found);
      const ended = machine.table.states[there.state._tag]?.final === true;
      if (!ended || replaces?.(there.state) !== true) return there.state;
    }
    const next: Stored = {
      revision: before === undefined ? 0 : before.revision + 1,
      write: named(),
      holder: epoch,
      owner: self,
      moves: before === undefined ? 0 : before.moves + 1,
      state: yield* Effect.orDie(machine.encode({ ...initial, _tag: machine.table.initial })),
    };
    const landed = yield* put({
      id,
      expected: before?.write ?? null,
      next,
      cause: { _tag: "Started" },
    });
    if (landed) {
      mine.add(id);
      looked.delete(id);
    }
    const stored = yield* current(id);
    return stored.state;
  });

  const send = Effect.fn("Machine.send")(function* (id: string, signal: State) {
    for (let tries = 0; tries < TRIES; tries++) {
      const { row, state } = yield* current(id);
      const at = yield* now;
      const done = yield* commit(id, row, state, { ...signal, at });
      if (done._tag === "Stayed") return state;
      if (done._tag === "Moved") return done.next;
    }
    return yield* stopped(id, "store", `the record changed ${TRIES} times under a signal`);
  });

  /** Each step is a trace of its own, linked to whoever runs the machine: a lifecycle takes many. */
  const runUntilBlocked = Effect.fnUntraced(function* (id: string) {
    while (true) {
      const done = yield* Spans.apart(step(id));
      if (done._tag === "Final" || done._tag === "Waiting") return done;
      if (done._tag === "Early") {
        const from = yield* now;
        yield* Effect.sleep(Duration.millis(done.until - from));
      }
    }
  });

  const read = Effect.fn("Machine.read")(function* (id: string) {
    const seen = yield* reading(id);
    if (Option.isSome(seen) && !seen.value.durable) {
      return yield* stopped(id, "unconfirmed", "the record may not survive a power cut yet");
    }
    const { state } = yield* decoded(id, seen);
    return state;
  });

  const driving: Driving<State, object, State, R> = {
    start,
    step,
    send,
    runUntilBlocked,
    read,
    now,
  };
  return driving;
});

export const make = <M extends Machine.Untyped, const W extends Work<M, unknown, unknown>>(
  machine: M,
  options: Options<M, W>,
): Effect.Effect<Driver<M, Outside<W>["needs"]>> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- where the states get their types back: the driver moves them by name, and what it stores and returns was built by the machine's table, which `Machine.define` typed.
  untyped(
    machine,
    options.store,
    options.holder,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- the handlers are looked up by the name of the state: `Work` has checked that each takes that state and gives an answer of its question.
    options.work as unknown as Readonly<
      Record<string, Handler<Outside<W>["error"], Outside<W>["needs"]>>
    >,
  ) as unknown as Effect.Effect<Driver<M, Outside<W>["needs"]>>;
