/**
 * The only module that knows `@typeonce/effect-machine`. It turns a table into one of its machines
 * and plans a move with it, so that what its checker explores is what runs.
 */
import * as TypeonceEffectMachine from "@typeonce/effect-machine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The fields of a state or an event: schemas that need no service to decode. */
export type Fields = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;

/** A state or an event: its name, and the fields its schema gives it. */
export interface Tagged {
  readonly _tag: string;
  readonly [field: string]: unknown;
}

export interface Branch {
  readonly when?: (state: Tagged, event: Tagged) => boolean;
  readonly to?: string;
  readonly data?: (state: Tagged, event: Tagged) => object;
}

export interface Table {
  readonly id: string;
  readonly initial: string;
  readonly events: Readonly<Record<string, Fields>>;
  /** Throws when the move from one state to the other must not happen. */
  readonly moved: (from: Tagged, to: Tagged) => void;
  readonly states: ReadonlyArray<{
    readonly name: string;
    readonly fields: Fields;
    readonly final: boolean;
    readonly on: ReadonlyArray<{
      readonly event: string;
      readonly branches: ReadonlyArray<Branch>;
    }>;
  }>;
}

interface Select {
  readonly target: (state: string, options: { readonly data: object }) => unknown;
  readonly stay: () => unknown;
}

interface Context {
  readonly state: Tagged;
  readonly event: Tagged;
  readonly select: Select;
}

/** A machine of the library: `TestPlanner.ts` explores it. */
export interface Compiled {
  readonly id: string;
}

interface Snapshot {
  readonly state: { readonly value: Tagged };
}

/** The part of the library used here, without its types. */
interface Library {
  readonly state: (options: object) => unknown;
  readonly events: (options: object) => unknown;
  readonly make: (options: object) => { readonly handle: (options: object) => Compiled };
  readonly plan: (
    machine: Compiled,
    snapshot: unknown,
    event: Tagged,
  ) => Effect.Effect<{ readonly next: Snapshot }, Error>;
  readonly decodeSnapshot: (machine: Compiled, encoded: unknown) => Effect.Effect<unknown, Error>;
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- the library's types name every state and event of a machine written by hand: a table built at runtime has none to give it.
const library = TypeonceEffectMachine.Machine as unknown as Library;

const without = (value: object, key: string) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

const transition = (branches: ReadonlyArray<Branch>, moved: Table["moved"]) => {
  const moves = new Set(branches.flatMap((branch) => (branch.to === undefined ? [] : [branch.to])));
  const stays = branches.some((branch) => branch.to === undefined);
  return {
    branches: [...[...moves].map((target) => ({ target })), ...(stays ? [{ stay: true }] : [])],
    resolve: ({ state, event, select }: Context) => {
      const branch = branches.find((each) => each.when?.(state, event) ?? true);
      if (branch?.to === undefined) return select.stay();
      // A move that spreads the state it leaves carries that state's tag.
      const data = without(branch.data?.(state, event) ?? {}, "_tag");
      moved(state, { ...data, _tag: branch.to });
      return select.target(branch.to, { data });
    },
  };
};

export const compile = (table: Table) => {
  const initial = table.states.find((state) => state.name === table.initial);
  const encoders = new Map(
    table.states.map((state) => [
      state.name,
      Schema.encodeUnknownEffect(Schema.toCodecJson(Schema.TaggedStruct(state.name, state.fields))),
    ]),
  );
  const machine = library
    .make({
      id: table.id,
      root: library.state({
        states: Object.fromEntries(
          table.states.map((state) => [
            state.name,
            state.final ? { type: "final", fields: state.fields } : { fields: state.fields },
          ]),
        ),
      }),
      events: library.events(table.events),
      input: Schema.Struct(initial?.fields ?? {}),
    })
    .handle({
      initial: { target: table.initial, data: ({ input }: { readonly input: object }) => input },
      states: Object.fromEntries(
        table.states
          .filter((state) => !state.final)
          .map((state) => [
            state.name,
            {
              on: Object.fromEntries(
                state.on.map(({ event, branches }) => [event, transition(branches, table.moved)]),
              ),
            },
          ]),
      ),
    });

  /** Where `state` goes on `event`. The cell must be a move: the caller answers the others itself. */
  const plan = Effect.fnUntraced(function* (state: Tagged, event: string, payload: object) {
    const encode = encoders.get(state._tag);
    if (encode === undefined) return yield* Effect.die(`${table.id} has no state ${state._tag}`);
    // The form `Machine.encodeSnapshot` writes: `Machine.test.ts` fails when a release changes it.
    const snapshot = yield* library.decodeSnapshot(machine, {
      _tag: "MachineSnapshot",
      version: 2,
      active: [{ path: "" }, { path: state._tag, value: yield* encode(state) }],
    });
    const planned = yield* library.plan(machine, snapshot, {
      ...without(payload, "_tag"),
      _tag: event,
    });
    return planned.next.state.value;
  }, Effect.orDie);

  return { machine, plan };
};
