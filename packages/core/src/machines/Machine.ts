/**
 * A lifecycle as a table: per state, what every event does. A state either asks one question,
 * waits for a signal, or is final. Its row must answer every signal, every answer of its question
 * with `Unknown` among them, and `Deadline` when it has one: a missing cell does not compile.
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The fields of a state or an event: schemas that need no service to decode. */
type Fields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;
type Events = Readonly<Record<string, Fields & { readonly at?: never }>>;
type Data<F extends Fields> = Schema.Struct.Type<F>;

/**
 * A question to the outside world, declared once. `Unknown` is always among its answers: the
 * driver gives it for a failure, a defect or no answer in time.
 */
export interface Question<Name extends string = string, Answers extends Events = Events> {
  readonly name: Name;
  readonly answers: Answers;
  /** How long one ask may take. */
  readonly within: Duration.Input;
  /** How long to wait before the same state asks again. */
  readonly again: Duration.Input;
}

/** The names the driver gives: no signal and no answer may take one. */
type Reserved = "Unknown" | "Deadline";

export const question = <const Name extends string, const Answers extends Events>(
  name: Name,
  answers: Answers & { readonly [N in Reserved]?: never },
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
      /**
       * The field with the time, in epoch milliseconds, from which `Deadline` comes instead of an
       * answer. The driver compares it with a clock that follows the wall clock when the process
       * starts and never goes back while it runs. After a restart a stored time is early or late
       * by as much as the wall clock was changed.
       */
      readonly until?: string;
      readonly waits?: never;
      readonly final?: never;
    }
  /** Nothing happens until a signal: the text says whose. */
  | {
      readonly waits: string;
      readonly asks?: never;
      readonly until?: never;
      readonly final?: never;
    }
  | { readonly final: true; readonly asks?: never; readonly until?: never; readonly waits?: never }
);

type States = Readonly<Record<string, StateSpec>>;
type Signals = Events;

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

type Go<S extends States, From extends keyof S, E, To extends keyof S> = {
  readonly [T in To]: { readonly to: T } & (Record<never, never> extends Data<S[T]["data"]>
    ? { readonly data?: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> }
    : { readonly data: (state: StateOf<S, From>, event: E & At) => Data<S[T]["data"]> });
}[To];

type Leaf<S extends States, From extends keyof S, E, To extends keyof S> =
  /** Nothing changes, for the reason given. */
  | { readonly stay: string }
  /** A defect when it happens, with the reason it should not. */
  | { readonly impossible: string }
  | (S[From] extends { readonly final: true } ? never : Go<S, From, E, To>);

type Guarded<S extends States, From extends keyof S, E, To extends keyof S> = Leaf<
  S,
  From,
  E,
  To
> & {
  readonly if: string;
  readonly when: (state: StateOf<S, From>, event: E & At) => boolean;
};

type Unguarded = { readonly if?: never; readonly when?: never };

/** One answer, or guarded ones tried in order with a last one that always applies. */
type Cell<S extends States, From extends keyof S, E, To extends keyof S = keyof S> =
  | (Leaf<S, From, E, To> & Unguarded)
  | readonly [...ReadonlyArray<Guarded<S, From, E, To>>, Leaf<S, From, E, To> & Unguarded];

/** The states that are not final. No answer is not a verdict: `Unknown` only moves to these. */
type Open<S extends States> = {
  readonly [K in keyof S]: S[K] extends { readonly final: true } ? never : K;
}[keyof S];

type Row<S extends States, G extends Signals, From extends keyof S> = {
  readonly [N in keyof G]: Cell<S, From, Data<G[N]>>;
} & (S[From] extends { readonly asks: Question<string, infer A> }
  ? { readonly [N in keyof A]: Cell<S, From, Data<A[N]>> } & {
      readonly Unknown: Cell<S, From, { readonly why: string }, Open<S>>;
    } & {
      readonly [N in keyof A & keyof G & string as `${N} is a signal and an answer`]: never;
    }
  : unknown) &
  (S[From] extends { readonly until: string }
    ? { readonly Deadline: Cell<S, From, unknown> }
    : unknown);

/** The fields of a state that hold a time. */
type Times<F extends Fields> = {
  readonly [K in keyof F]: Data<F> extends { readonly [N in K]: number } ? K : never;
}[keyof F];

/** What the shape of `S` and `G` cannot say on its own: an error names the field to fix. */
type Sound<S extends States, G extends Signals> = {
  readonly states: {
    readonly [K in keyof S]: S[K] extends { readonly until: string }
      ? { readonly until: Times<S[K]["data"]> }
      : unknown;
  };
  readonly signals: G & { readonly [N in Reserved]?: never };
};

export interface Spec<S extends States, G extends Signals, I extends keyof S & string> {
  readonly id: string;
  /** Positive integer identifying the stored state format. Defaults to 1. */
  readonly version?: number;
  /** Per older version, what makes a stored state of it one of the next. Without it, it is refused. */
  readonly upgrades?: Readonly<Record<number, (stored: Tagged) => Tagged>>;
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

/** A stored state this release cannot read: a later one wrote it, or an older one without a step. */
export class OtherFormat extends Schema.TaggedError<OtherFormat>()("MachineOtherFormat", {
  machine: Schema.String,
  found: Schema.NullOr(Schema.Int),
  known: Schema.Int,
}) {
  override get message() {
    const { machine, found, known } = this;
    if (found === null) return `The record of ${machine} does not say which format it has.`;
    return found > known
      ? `The record of ${machine} has format ${found}, of a later release. This one reads up to ${known}.`
      : `The record of ${machine} has format ${found}, which this release cannot bring to ${known}.`;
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

/** `branch`: which answer of the cell applied, as `describe` names it. */
export type Planned =
  | { readonly _tag: "Moved"; readonly next: Tagged; readonly branch: string }
  | { readonly _tag: "Stayed"; readonly reason: string; readonly branch: string };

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
  readonly version?: number;
  readonly upgrades?: Readonly<Record<number, (stored: Tagged) => Tagged>>;
  readonly initial: string;
  readonly states: States;
  readonly signals: Signals;
  readonly facts?: Readonly<Record<string, (state: Tagged) => boolean>>;
  readonly on: Readonly<Record<string, Readonly<Record<string, Branch | ReadonlyArray<Branch>>>>>;
}

type Mode = "run" | "unwind" | "wait";

/** A machine without the types of its states: what runs. */
export interface Untyped {
  readonly modes?: Readonly<Record<string, Mode>>;
  readonly id: string;
  readonly table: Table;
  /** Every event by the name `describe` gives it, with the fields it carries. */
  readonly events: Readonly<Record<string, Fields>>;
  readonly version: number;
  /** Whether `decode` takes the format of `stored`: this one, or one that has every step to it. */
  readonly reads: (stored: unknown) => boolean;
  readonly decode: (stored: unknown) => Effect.Effect<Tagged, Schema.SchemaError | OtherFormat>;
  /** The state as it is stored, with its `format`. */
  readonly encode: (state: Tagged) => Effect.Effect<unknown, Schema.SchemaError>;
  /** What `event` does in `state`. Dies with a `Defect` on an impossible one. */
  readonly plan: (state: Tagged, event: Happened) => Effect.Effect<Planned>;
}

export interface Machine<
  S extends States,
  G extends Signals,
  I extends keyof S & string,
> extends Untyped {
  /** Apply a signal in memory. State fields must support synchronous validation. */
  readonly transition: (state: StateOf<S>, signal: SignalOf<G> & At) => StateOf<S>;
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
  state?.asks !== undefined && !(key in signals) && key !== "Deadline"
    ? `${state.asks.name}.${key}`
    : key;

/** A time in epoch milliseconds: what every event carries, and what a deadline is. */
export const at = Schema.Int;

const eventsOf = (table: Table) => {
  const events: Record<string, Fields> = {};
  for (const [name, fields] of Object.entries(table.signals)) events[name] = { ...fields, at };
  for (const state of Object.values(table.states)) {
    if (state.asks === undefined) continue;
    if (state.until !== undefined) events["Deadline"] = { at };
    const answers = { ...state.asks.answers, Unknown: { why: Schema.String } };
    for (const [name, fields] of Object.entries(answers)) {
      events[`${state.asks.name}.${name}`] = { ...fields, at };
    }
  }
  return events;
};

/** The events the row of `state` must answer. */
const keysOf = (state: StateSpec, signals: Signals) => [
  ...Object.keys(signals),
  ...(state.asks === undefined ? [] : [...Object.keys(state.asks.answers), "Unknown"]),
  ...(state.until === undefined ? [] : ["Deadline"]),
];

const wrongCell = (table: Table, from: string, key: string) => {
  const cell = table.on[from]?.[key];
  if (cell === undefined) return ["has no cell"];
  const branches = branchesOf(cell);
  return branches.flatMap((branch, index) => {
    const last = index === branches.length - 1;
    const target = branch.to === undefined ? undefined : table.states[branch.to];
    return [
      ...((branch.when === undefined) === last ? [] : ["needs guards on all but its last branch"]),
      ...(branch.to !== undefined && target === undefined ? [`moves to ${branch.to}`] : []),
      ...(branch.to !== undefined && table.states[from]?.final === true
        ? ["moves out of a final state"]
        : []),
      ...(key === "Unknown" && target?.final === true
        ? [`takes no answer for a verdict: it moves to the final ${branch.to}`]
        : []),
    ];
  });
};

/** What the types of `define` refuse, for a table that got past them. */
const wrong = (table: Table) => {
  const events = [
    ...Object.entries(table.signals),
    ...Object.values(table.states).flatMap((state) => Object.entries(state.asks?.answers ?? {})),
  ];
  const states = Object.entries(table.states).flatMap(([name, state]) => {
    const kinds = [state.asks, state.waits, state.final].filter((kind) => kind !== undefined);
    const keys = keysOf(state, table.signals);
    return [
      ...(kinds.length === 1 ? [] : ["asks, waits or is final: exactly one of them"]),
      ...(state.until === undefined || state.until in state.data
        ? []
        : [`has no field ${state.until} for its deadline`]),
      ...keys
        .filter((key, index) => keys.indexOf(key) !== index)
        .map((key) => `has ${key} as a signal and as an answer`),
      ...keys.flatMap((key) => wrongCell(table, name, key).map((why) => `on ${key} ${why}`)),
    ].map((why) => `${name} ${why}`);
  });
  return [
    ...events
      .filter(([name]) => name === "Unknown" || name === "Deadline")
      .map(([name]) => `${name} is a name of the driver`),
    ...events
      .filter(([, fields]) => "at" in fields)
      .map(([name]) => `${name} cannot declare at because the driver supplies it`),
    ...Object.entries(table.states)
      .filter(([, state]) => "format" in state.data)
      .map(([name]) => `${name} has a field format, which every stored state has already`),
    ...(table.initial in table.states ? [] : [`${table.initial} is not a state`]),
    ...states,
  ];
};

/** The name of one branch of a cell, the same for `plan` and `describe`. */
const branchName = (from: string, event: string, index: number) => `${from}/${event}/${index}`;

const formatOf = Schema.decodeUnknownOption(
  Schema.StructWithRest(Schema.Struct({ format: Schema.Int, _tag: Schema.String }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);

const build = (table: Table) => {
  const { id, states, on, version = 1, upgrades = {} } = table;
  const problems = wrong(table);
  if (!Number.isSafeInteger(version) || version < 1) {
    problems.push("version must be a positive safe integer");
  }
  if (problems.length > 0) {
    throw new Error(`The table of ${id} is wrong. ${problems.join(". ")}.`);
  }
  const State = Schema.toCodecJson(
    Schema.Union(
      Object.entries(states).map(([name, state]) => Schema.TaggedStruct(name, state.data)),
    ),
  );
  const decodeState = Schema.decodeUnknownEffect(State);
  const encodeState = Schema.encodeUnknownEffect(State);
  const encode = (state: Tagged) =>
    Effect.map(encodeState(state), (fields): unknown => Object.assign({ format: version }, fields));
  const supports = (found: number) => {
    if (found < 1 || found > version) return false;
    for (let format = found; format < version; format++) {
      if (upgrades[format] === undefined) return false;
    }
    return true;
  };
  const reads = (stored: unknown) =>
    Option.exists(formatOf(stored), ({ format }) => supports(format));
  const decode = Effect.fnUntraced(function* (stored: unknown) {
    const read = Option.getOrUndefined(formatOf(stored));
    if (read === undefined || !supports(read.format)) {
      return yield* OtherFormat.make({ machine: id, found: read?.format ?? null, known: version });
    }
    const { format: found, ...fields } = read;
    let state: Tagged = fields;
    for (let format = found; format < version; format++) state = upgrades[format]?.(state) ?? state;
    return yield* decodeState(state);
  });
  const defect = (state: Tagged, event: Happened, kind: Defect["kind"], reason: string): never => {
    throw Defect.make({ machine: id, state: state._tag, event: event._tag, kind, reason });
  };
  const select = (state: Tagged, event: Happened): Planned => {
    const cell = on[state._tag]?.[event._tag];
    if (cell === undefined)
      return defect(state, event, "table", "the state has no cell for this event");
    const branches = branchesOf(cell);
    const index = branches.findIndex((each) => each.when?.(state, event) ?? true);
    const found = branches[index];
    if (found === undefined) return defect(state, event, "table", "no branch applies");
    if (found.impossible !== undefined) return defect(state, event, "impossible", found.impossible);
    const branch = branchName(
      state._tag,
      eventName(states[state._tag], event._tag, table.signals),
      index,
    );
    if (found.to === undefined) return { _tag: "Stayed", reason: found.stay ?? "", branch };
    return { _tag: "Moved", next: { ...found.data?.(state, event), _tag: found.to }, branch };
  };
  const checked = (state: Tagged, event: Happened, next: Tagged) => {
    for (const [name, holds] of Object.entries(table.facts ?? {})) {
      if (holds(state) && !holds(next)) {
        return defect(state, event, "table", `the move to ${next._tag} loses the fact ${name}`);
      }
    }
    return next;
  };
  const validate = Schema.decodeUnknownOption(Schema.toType(State));
  const transition = (state: Tagged, event: Happened) => {
    const move = select(state, event);
    if (move._tag === "Stayed") return state;
    const next = validate(move.next);
    if (Option.isNone(next))
      return defect(
        state,
        event,
        "table",
        `the move to ${move.next._tag} builds data that state refuses`,
      );
    return checked(state, event, next.value);
  };
  const plan = Effect.fnUntraced(function* (state: Tagged, event: Happened) {
    const move = select(state, event);
    if (move._tag === "Stayed") return move;
    // What storage does to a state: the move must give what the state it enters holds.
    const next = yield* encode(move.next).pipe(
      Effect.flatMap(decode),
      Effect.catch((error): Effect.Effect<never> =>
        defect(
          state,
          event,
          "table",
          `the move to ${move.next._tag} builds data that state refuses: ${error.message}`,
        ),
      ),
    );
    return { ...move, next: checked(state, event, next) };
  });
  return { id, version, table, events: eventsOf(table), reads, decode, encode, plan, transition };
};

/** Throws when the table is wrong in a way its types did not catch. */
export const define = <
  const S extends States,
  const G extends Signals,
  const I extends keyof S & string,
>(
  spec: Spec<S, G, I> & Sound<S, G>,
): Machine<S, G, I> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the one place a table typed by its states becomes one read by name: the types above hold for whoever wrote it, and nothing below needs them.
  build(spec as unknown as Table) as unknown as Machine<S, G, I>;

/** A stored state of `machine`, with the type of the state it is. */
export const decode = <M extends Untyped>(
  machine: M,
  stored: unknown,
): Effect.Effect<State<M>, Schema.SchemaError | OtherFormat> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the machine's own schema decoded it: it is one of the states its table was typed with.
  machine.decode(stored) as unknown as Effect.Effect<State<M>, Schema.SchemaError | OtherFormat>;

/** Progress within one drive. A restart always starts fresh. */
export type Progress = "fresh" | "verified" | "stopped" | "cleaned";

/** Attach an ordered plan to a machine. Each pass reads the caller's current steps.
 * A restart or failed attempt requires verification before any step can run.
 * Only plan cleanup after workers stop and cancellation is visible in the steps. */
export const sequence = <M extends Untyped, Step extends object>(
  machine: M,
  options: {
    readonly modes: string extends keyof StatesOf<M>
      ? never
      : {
          readonly [K in keyof StatesOf<M>]: StatesOf<M>[K] extends { readonly final: true }
            ? "wait"
            : Mode;
        };
    readonly done: (step: Step) => boolean;
    readonly active: (step: Step) => boolean;
    readonly needsCleanup: (step: Step) => boolean;
  },
) => {
  const { done, active, needsCleanup } = options;
  const modes = Object.freeze({ ...options.modes });
  const states = machine.table.states;
  for (const [name, state] of Object.entries(states)) {
    const mode = modes[name];
    if (mode !== "wait" && (state.final === true || (mode !== "run" && mode !== "unwind"))) {
      throw new Error(`Invalid sequence mode for ${machine.id} in ${name}`);
    }
  }
  for (const name of Object.keys(modes)) {
    if (!Object.hasOwn(states, name)) throw new Error(`Unknown state ${name} in ${machine.id}`);
  }
  const next = (state: State<M>, steps: ReadonlyArray<Step>, progress: Progress) => {
    const mode = modes[state._tag];
    if (mode === undefined) throw new Error(`No sequence mode for ${machine.id} in ${state._tag}`);
    switch (mode) {
      case "wait":
        return { _tag: "Wait" } as const;
      case "run": {
        if (progress !== "verified") return { _tag: "Verify" } as const;
        const step = steps.find((step) => !done(step));
        return step === undefined
          ? ({ _tag: "Complete" } as const)
          : ({ _tag: "RunStep", step } as const);
      }
      case "unwind": {
        const cancel = steps.filter(active);
        if (cancel.length > 0 || (progress !== "stopped" && progress !== "cleaned")) {
          return { _tag: "StopWorkers", steps, cancel } as const;
        }
        return progress === "stopped"
          ? ({ _tag: "Cleanup", steps: steps.filter(needsCleanup) } as const)
          : ({ _tag: "Finish" } as const);
      }
    }
  };
  return { ...machine, modes, next };
};

const kindOf = (state: StateSpec) =>
  state.asks !== undefined ? "asks" : state.waits !== undefined ? "waits" : "final";

/** A machine as plain data, for a tool that draws it. */
export const describe = ({ table, version, modes }: Untyped) => {
  const questions = new Map<string, Question>();
  for (const state of Object.values(table.states)) {
    if (state.asks !== undefined) questions.set(state.asks.name, state.asks);
  }
  return {
    id: table.id,
    version,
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
      ...(modes === undefined ? {} : { mode: modes[name] ?? null }),
      data: Object.keys(state.data),
      kind: kindOf(state),
      asks: state.asks?.name ?? null,
      waits: state.waits ?? null,
      until: state.until ?? null,
    })),
    transitions: Object.entries(table.states).flatMap(([from, state]) =>
      Object.entries(table.on[from] ?? {}).flatMap(([key, cell]) => {
        const event = eventName(state, key, table.signals);
        return branchesOf(cell).map((branch, index) => ({
          id: branchName(from, event, index),
          from,
          event,
          if: branch.if ?? null,
          kind:
            branch.to !== undefined ? "move" : branch.stay !== undefined ? "stay" : "impossible",
          to: branch.to ?? null,
          reason: branch.stay ?? branch.impossible ?? null,
        }));
      }),
    ),
  };
};
