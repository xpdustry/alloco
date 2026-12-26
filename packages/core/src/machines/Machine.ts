/**
 * A lifecycle as a table: per state, what every event does. A state either asks one question,
 * waits for a signal, or is final. Its row must answer every signal, every answer of its question
 * with `Unknown` among them, and `Deadline` when it has one: a missing cell does not compile.
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The fields of a state or an event: schemas that need no service to decode. */
type Fields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;
type Data<F extends Fields> = Schema.Struct.Type<F>;

/**
 * A question to the outside world, declared once. `Unknown` is always among its answers: the
 * driver gives it for a failure, a defect or no answer in time.
 */
export interface Question<
  Name extends string = string,
  Answers extends Readonly<Record<string, Fields>> = Readonly<Record<string, Fields>>,
> {
  readonly name: Name;
  readonly answers: Answers;
  /** How long one ask may take. */
  readonly within: Duration.Input;
  /** How long to wait before the same state asks again. */
  readonly again: Duration.Input;
}

export const question = <
  const Name extends string,
  const Answers extends Readonly<Record<string, Fields>>,
>(
  name: Name,
  answers: Answers & { readonly Unknown?: never },
  options?: { readonly within?: Duration.Input; readonly again?: Duration.Input },
): Question<Name, Answers> => ({
  name,
  answers,
  within: options?.within ?? "30 seconds",
  again: options?.again ?? "1 second",
});

export type AnswerOf<Q> =
  Q extends Question<string, infer A>
    ? { readonly [N in keyof A]: { readonly _tag: N } & Data<A[N]> }[keyof A]
    : never;

type StateSpec = {
  readonly data: Fields;
  /** What holds while the machine is in this state. */
  readonly about: string;
} & (
  | {
      readonly asks: Question;
      /** The field with the time, in epoch milliseconds, after which `Deadline` comes instead. */
      readonly until?: string;
    }
  /** Nothing happens until a signal: the text says whose. */
  | { readonly waits: string }
  | { readonly final: true }
);

type States = Readonly<Record<string, StateSpec>>;
type Signals = Readonly<Record<string, Fields>>;

export type StateOf<S extends States, K extends keyof S = keyof S> = K extends keyof S & string
  ? { readonly _tag: K } & Data<S[K]["data"]>
  : never;

export type SignalOf<G extends Signals> = {
  readonly [N in keyof G]: { readonly _tag: N } & Data<G[N]>;
}[keyof G];

/** When the event reached the driver, in epoch milliseconds. */
interface At {
  readonly at: number;
}

type Go<S extends States, From extends keyof S, E> = {
  readonly [T in keyof S]: { readonly to: T } & (Record<never, never> extends Data<S[T]["data"]>
    ? { readonly data?: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> }
    : { readonly data: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> });
}[keyof S];

type Leaf<S extends States, From extends keyof S, E> =
  /** Nothing changes, for the reason given. */
  | { readonly stay: string }
  /** A defect when it happens, with the reason it should not. */
  | { readonly impossible: string }
  | (S[From] extends { readonly final: true } ? never : Go<S, From, E>);

type Guarded<S extends States, From extends keyof S, E> = Leaf<S, From, E> & {
  readonly if: string;
  readonly when: (state: StateOf<S, From>, event: E & At) => boolean;
};

/** One answer, or guarded ones tried in order with a last one that always applies. */
type Cell<S extends States, From extends keyof S, E> =
  | Leaf<S, From, E>
  | readonly [...ReadonlyArray<Guarded<S, From, E>>, Leaf<S, From, E>];

type Row<S extends States, G extends Signals, From extends keyof S> = {
  readonly [N in keyof G]: Cell<S, From, Data<G[N]>>;
} & (S[From] extends { readonly asks: Question<string, infer A> }
  ? { readonly [N in keyof A]: Cell<S, From, Data<A[N]>> } & {
      readonly Unknown: Cell<S, From, { readonly why: string }>;
    }
  : unknown) &
  (S[From] extends { readonly until: string }
    ? { readonly Deadline: Cell<S, From, unknown> }
    : unknown);

export interface Spec<S extends States, G extends Signals, I extends keyof S & string> {
  readonly id: string;
  readonly states: S;
  /** What may arrive from outside at any time: a person, the API, an event of the engine. */
  readonly signals: G;
  readonly initial: I;
  /** What only ever becomes true: a move that would make one false again is a defect. */
  readonly facts?: Readonly<Record<string, (state: StateOf<S>) => boolean>>;
  readonly on: NoInfer<{ readonly [From in keyof S]: Row<S, G, From> }>;
}

export class Defect extends Schema.TaggedError<Defect>()("MachineDefect", {
  machine: Schema.String,
  state: Schema.String,
  event: Schema.String,
  /** `impossible`: the table says the event cannot come there. `table`: the table is wrong. */
  kind: Schema.Literals(["impossible", "table"]),
  reason: Schema.String,
}) {
  override get message() {
    return `${this.machine} in ${this.state} got ${this.event}: ${this.reason}`;
  }
}

/** A state or an event: its name, and the fields its schema gives it. */
export interface Tagged {
  readonly _tag: string;
  readonly [field: string]: unknown;
}

/** An event as a row names it: a signal, an answer of the state's question, or `Deadline`. */
export interface Happened extends Tagged {
  readonly at: number;
}

/** `branch`: which answer of the cell applied, counted from 0. */
export type Planned =
  | {
      readonly _tag: "Moved";
      readonly next: Tagged;
      readonly branch: number;
      readonly if: string | null;
    }
  | { readonly _tag: "Stayed"; readonly reason: string; readonly branch: number };

interface Branch {
  readonly if?: string;
  readonly when?: (state: Tagged, event: Tagged) => boolean;
  readonly stay?: string;
  readonly impossible?: string;
  readonly to?: string;
  readonly data?: (state: Tagged, event: Tagged) => object;
}

/** A table as the driver and the tools read it: by the names of its states and events. */
interface Table {
  readonly id: string;
  readonly initial: string;
  readonly states: States;
  readonly signals: Signals;
  readonly facts?: Readonly<Record<string, (state: Tagged) => boolean>>;
  readonly on: Readonly<Record<string, Readonly<Record<string, Branch | ReadonlyArray<Branch>>>>>;
}

/** A machine without the types of its states: what runs. */
export interface Untyped {
  readonly id: string;
  readonly table: Table;
  /** Every event by the name `describe` gives it, with the fields it carries. */
  readonly events: Readonly<Record<string, Fields>>;
  readonly decode: (stored: unknown) => Effect.Effect<Tagged, Schema.SchemaError>;
  readonly encode: (state: Tagged) => Effect.Effect<unknown, Schema.SchemaError>;
  /** What `event` does in `state`. Dies with a `Defect` on an impossible one. */
  readonly plan: (state: Tagged, event: Happened) => Effect.Effect<Planned>;
}

export interface Machine<
  S extends States,
  G extends Signals,
  I extends keyof S & string,
> extends Untyped {
  readonly "~types"?: { readonly states: S; readonly signals: G; readonly initial: I };
}

type Types<M extends Untyped> = NonNullable<M extends { readonly "~types"?: infer T } ? T : never>;
export type StatesOf<M extends Untyped> =
  Types<M> extends { readonly states: infer S extends States } ? S : never;
export type State<M extends Untyped> = StateOf<StatesOf<M>>;
export type Signal<M extends Untyped> =
  Types<M> extends { readonly signals: infer G extends Signals } ? SignalOf<G> : never;
export type Initial<M extends Untyped> =
  Types<M> extends { readonly initial: infer I extends keyof StatesOf<M> }
    ? Data<StatesOf<M>[I]["data"]>
    : never;

const isList = (cell: Branch | ReadonlyArray<Branch>): cell is ReadonlyArray<Branch> =>
  Array.isArray(cell);
const branchesOf = (cell: Branch | ReadonlyArray<Branch>) => (isList(cell) ? cell : [cell]);

/** The answers of a question carry its name: two states may ask questions with a `Ready`. */
export const eventName = (state: StateSpec | undefined, key: string, signals: Signals) =>
  state !== undefined && "asks" in state && !(key in signals) && key !== "Deadline"
    ? `${state.asks.name}.${key}`
    : key;

/** A time in epoch milliseconds: what every event carries, and what a deadline is. */
export const at = Schema.Int;

const eventsOf = (table: Table) => {
  const events: Record<string, Fields> = {};
  for (const [name, fields] of Object.entries(table.signals)) events[name] = { ...fields, at };
  for (const state of Object.values(table.states)) {
    if (!("asks" in state)) continue;
    if (state.until !== undefined) events["Deadline"] = { at };
    const answers = { ...state.asks.answers, Unknown: { why: Schema.String } };
    for (const [name, fields] of Object.entries(answers)) {
      events[`${state.asks.name}.${name}`] = { ...fields, at };
    }
  }
  return events;
};

const build = (table: Table): Untyped => {
  const { id, states, on } = table;
  const State = Schema.toCodecJson(
    Schema.Union(
      Object.entries(states).map(([name, state]) => Schema.TaggedStruct(name, state.data)),
    ),
  );
  const decode = Schema.decodeUnknownEffect(State);
  const encode = Schema.encodeUnknownEffect(State);
  const plan = Effect.fnUntraced(function* (state: Tagged, event: Happened) {
    const defect = (kind: Defect["kind"], reason: string) =>
      Effect.die(Defect.make({ machine: id, state: state._tag, event: event._tag, kind, reason }));
    const cell = on[state._tag]?.[event._tag];
    if (cell === undefined) return yield* defect("table", "the state has no cell for this event");
    const branches = branchesOf(cell);
    const index = branches.findIndex((each) => each.when?.(state, event) ?? true);
    const branch = branches[index];
    if (branch === undefined) return yield* defect("table", "no branch applies");
    if (branch.impossible !== undefined) return yield* defect("impossible", branch.impossible);
    const { to } = branch;
    if (to === undefined)
      return { _tag: "Stayed" as const, reason: branch.stay ?? "", branch: index };
    // What storage does to a state: the move must give what the state it enters holds.
    const next = yield* encode({ ...branch.data?.(state, event), _tag: to }).pipe(
      Effect.flatMap(decode),
      Effect.catch((error) =>
        defect("table", `the move to ${to} builds data that state refuses: ${error.message}`),
      ),
    );
    for (const [name, holds] of Object.entries(table.facts ?? {})) {
      if (holds(state) && !holds(next)) {
        return yield* defect("table", `the move to ${to} loses the fact ${name}`);
      }
    }
    return { _tag: "Moved" as const, next, branch: index, if: branch.if ?? null };
  });
  return { id, table, events: eventsOf(table), decode, encode, plan };
};

export const define = <
  const S extends States,
  const G extends Signals,
  const I extends keyof S & string,
>(
  spec: Spec<S, G, I>,
): Machine<S, G, I> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the one place a table typed by its states becomes one read by name: the types above hold for whoever wrote it, and nothing below needs them.
  build(spec as unknown as Table);

/** A machine as plain data, for a tool that draws it. */
export const describe = ({ table }: Untyped) => {
  const questions = new Map<string, Question>();
  for (const state of Object.values(table.states)) {
    if ("asks" in state) questions.set(state.asks.name, state.asks);
  }
  return {
    id: table.id,
    initial: table.initial,
    signals: Object.keys(table.signals),
    facts: Object.keys(table.facts ?? {}),
    questions: [...questions.values()].map((asked) => ({
      name: asked.name,
      answers: [...Object.keys(asked.answers), "Unknown"],
    })),
    states: Object.entries(table.states).map(([name, state]) => ({
      name,
      about: state.about,
      data: Object.keys(state.data),
      kind: "asks" in state ? "asks" : "waits" in state ? "waits" : "final",
      asks: "asks" in state ? state.asks.name : null,
      waits: "waits" in state ? state.waits : null,
      until: "asks" in state ? (state.until ?? null) : null,
    })),
    transitions: Object.entries(table.states).flatMap(([from, state]) =>
      Object.entries(table.on[from] ?? {}).flatMap(([key, cell]) =>
        branchesOf(cell).map((branch) => ({
          from,
          event: eventName(state, key, table.signals),
          if: branch.if ?? null,
          kind:
            branch.to !== undefined ? "move" : branch.stay !== undefined ? "stay" : "impossible",
          to: branch.to ?? null,
          reason: branch.stay ?? branch.impossible ?? null,
        })),
      ),
    ),
  };
};
