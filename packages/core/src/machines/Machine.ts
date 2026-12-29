/**
 * A lifecycle as a table: per state, what every signal does. A state waits for a signal or is
 * final. Its row must answer every signal: a missing cell does not compile.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The fields of a state or an event: schemas that need no service to decode. */
type Fields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;
type Events = Readonly<Record<string, Fields>>;
type Data<F extends Fields> = Schema.Struct.Type<F>;

type StateSpec = {
  readonly data: Fields;
  /** What holds while the machine is in this state. */
  readonly about: string;
} & (
  | {
      /** Nothing happens until a signal: the text says whose. */
      readonly waits: string;
      readonly final?: never;
    }
  | { readonly final: true; readonly waits?: never }
);

type States = Readonly<Record<string, StateSpec>>;

type StateOf<S extends States, K extends keyof S = keyof S> = K extends keyof S & string
  ? { readonly _tag: K } & Data<S[K]["data"]>
  : never;

type SignalOf<G extends Events> = {
  readonly [N in keyof G]: { readonly _tag: N } & Data<G[N]>;
}[keyof G];

type Go<S extends States, From extends keyof S, E> = {
  readonly [T in keyof S]: { readonly to: T } & (Record<never, never> extends Data<S[T]["data"]>
    ? { readonly data?: (state: StateOf<S, From>, event: E) => Data<S[T]["data"]> }
    : { readonly data: (state: StateOf<S, From>, event: E) => Data<S[T]["data"]> });
}[keyof S];

type Leaf<S extends States, From extends keyof S, E> =
  /** Nothing changes, for the reason given. */
  | { readonly stay: string }
  /** A defect when it happens, with the reason it should not. */
  | { readonly impossible: string }
  | (S[From] extends { readonly final: true } ? never : Go<S, From, E>);

type Guarded<S extends States, From extends keyof S, E> = Leaf<S, From, E> & {
  readonly if: string;
  readonly when: (state: StateOf<S, From>, event: E) => boolean;
};

type Unguarded = { readonly if?: never; readonly when?: never };

/** One answer, or guarded ones tried in order with a last one that always applies. */
type Cell<S extends States, From extends keyof S, E> =
  | (Leaf<S, From, E> & Unguarded)
  | readonly [...ReadonlyArray<Guarded<S, From, E>>, Leaf<S, From, E> & Unguarded];

type Row<S extends States, G extends Events, From extends keyof S> = {
  readonly [N in keyof G]: Cell<S, From, Data<G[N]>>;
};

interface Spec<S extends States, G extends Events, I extends keyof S & string> {
  readonly id: string;
  readonly states: S;
  /** What may arrive from outside at any time: a person, the API, an event of the engine. */
  readonly signals: G;
  readonly initial: I;
  /** What only ever becomes true: a move that would make one false again is a defect. */
  readonly facts?: Readonly<Record<string, (state: StateOf<S>) => boolean>>;
  readonly on: NoInfer<{ readonly [From in keyof S]: Row<S, G, From> }>;
}

class Defect extends Schema.TaggedError<Defect>()("MachineDefect", {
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

/** `branch`: which answer of the cell applied, as traces name it. */
type Planned<Next = Tagged> =
  | { readonly _tag: "Moved"; readonly next: Next; readonly branch: string }
  | { readonly _tag: "Stayed"; readonly reason: string; readonly branch: string };

interface Branch {
  readonly when?: (state: Tagged, event: Tagged) => boolean;
  readonly stay?: string;
  readonly impossible?: string;
  readonly to?: string;
  readonly data?: (state: Tagged, event: Tagged) => object;
}

/** A table indexed by state and event names. */
interface Table {
  readonly id: string;
  readonly initial: string;
  readonly states: States;
  readonly signals: Events;
  readonly facts?: Readonly<Record<string, (state: Tagged) => boolean>>;
  readonly on: Readonly<Record<string, Readonly<Record<string, Branch | ReadonlyArray<Branch>>>>>;
}

type Mode = "run" | "unwind" | "wait";

export interface Untyped {
  readonly id: string;
  /** Apply one event synchronously. An impossible event throws a `Defect`. */
  decide(state: Tagged, event: Tagged): Planned;
}

interface Machine<S extends States, G extends Events, I extends keyof S & string> {
  readonly id: string;
  readonly decide: (state: StateOf<S>, signal: SignalOf<G>) => Planned<StateOf<S>>;
  /** Return only the resulting state, preserving its identity on a stay. */
  readonly transition: (state: StateOf<S>, signal: SignalOf<G>) => StateOf<S>;
  readonly "~types"?: { readonly states: S; readonly signals: G; readonly initial: I };
}

type Types<M extends Untyped> = NonNullable<M extends { readonly "~types"?: infer T } ? T : never>;
type StatesOf<M extends Untyped> =
  Types<M> extends { readonly states: infer S extends States } ? S : never;
export type State<M extends Untyped> = StateOf<StatesOf<M>>;
export type Signal<M extends Untyped> =
  Types<M> extends { readonly signals: infer G extends Events } ? SignalOf<G> : never;
const isList = (cell: Branch | ReadonlyArray<Branch>): cell is ReadonlyArray<Branch> =>
  Array.isArray(cell);
const branchesOf = (cell: Branch | ReadonlyArray<Branch>) => (isList(cell) ? cell : [cell]);

const build = (table: Table) => {
  const { id, states, on } = table;
  const validators = new Map(
    Object.entries(states).map(([name, state]) => {
      const decode =
        Object.keys(state.data).length === 0
          ? () => Option.some({ _tag: name })
          : Schema.decodeUnknownOption(Schema.toType(Schema.TaggedStruct(name, state.data)));
      return [name, decode] as const;
    }),
  );
  const defect = (state: Tagged, event: Tagged, kind: Defect["kind"], reason: string): never => {
    throw Defect.make({ machine: id, state: state._tag, event: event._tag, kind, reason });
  };
  const decide = (state: Tagged, event: Tagged): Planned => {
    const cell = on[state._tag]?.[event._tag];
    if (cell === undefined)
      return defect(state, event, "table", "the state has no cell for this event");
    const branches = branchesOf(cell);
    const index = branches.findIndex((each) => each.when?.(state, event) ?? true);
    const found = branches[index];
    if (found === undefined) return defect(state, event, "table", "no branch applies");
    if (found.impossible !== undefined) return defect(state, event, "impossible", found.impossible);
    const branch = `${state._tag}/${event._tag}/${index}`;
    if (found.to === undefined) return { _tag: "Stayed", reason: found.stay ?? "", branch };
    const decoded = validators.get(found.to)?.({ ...found.data?.(state, event), _tag: found.to });
    if (decoded === undefined || Option.isNone(decoded)) {
      return defect(
        state,
        event,
        "table",
        `the move to ${found.to} builds data that state refuses`,
      );
    }
    const next = decoded.value;
    for (const [name, holds] of Object.entries(table.facts ?? {})) {
      if (holds(state) && !holds(next)) {
        return defect(state, event, "table", `the move to ${next._tag} loses the fact ${name}`);
      }
    }
    return { _tag: "Moved", next, branch };
  };
  const transition = (state: Tagged, event: Tagged) => {
    const move = decide(state, event);
    return move._tag === "Moved" ? move.next : state;
  };
  return { id, decide, transition };
};

export const define = <
  const S extends States,
  const G extends Events,
  const I extends keyof S & string,
>(
  spec: Spec<S, G, I>,
): Machine<S, G, I> =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- the one place a table typed by its states becomes one read by name: the types above hold for whoever wrote it, and nothing below needs them.
  build(spec as unknown as Table) as unknown as Machine<S, G, I>;

/** Progress within one drive. A restart always starts fresh. */
export type Progress = "fresh" | "stopped" | "cleaned";

/** Attach an ordered plan to a machine. Each pass reads the caller's current steps.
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
  const modes: Readonly<Record<string, Mode>> = options.modes;
  const next = (state: State<M>, steps: ReadonlyArray<Step>, progress: Progress) => {
    const mode = modes[state._tag];
    if (mode === undefined) throw new Error(`No sequence mode for ${machine.id} in ${state._tag}`);
    switch (mode) {
      case "wait":
        return { _tag: "Wait" } as const;
      case "run": {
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

/** Decide from one snapshot. The first non-null result wins, otherwise the final rule runs. */
export const reconcile = <
  Input,
  Output extends NonNullable<unknown>,
  const Name extends string,
>(spec: {
  readonly id: string;
  readonly rules: ReadonlyArray<readonly [Name, (input: NoInfer<Input>) => NoInfer<Output> | null]>;
  readonly otherwise: readonly [Name, (input: Input) => Output];
}) => {
  const {
    id,
    otherwise: [fallback, last],
  } = spec;
  const checks = spec.rules.map(([rule, apply]) => ({ rule, apply }));
  const rules = Object.freeze([...checks.map(({ rule }) => rule), fallback]);
  if (new Set(rules).size !== rules.length) throw new Error(`Duplicate rule in ${id}`);
  const decide = (input: Input) => {
    for (const { rule, apply } of checks) {
      const value = apply(input);
      if (value !== null) return { rule, value };
    }
    return { rule: fallback, value: last(input) };
  };
  return { id, rules, decide };
};
