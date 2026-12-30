import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Command, Subscription } from "effect/ui";

/**
 * The form for a server's source, whose unsaved changes a deploy would leave out. Its save is a
 * deploy, which goes by the server's other settings: it comes last, and only once those are saved.
 */
export const SOURCE_FORM = "Source";

export const FormOrder = Schema.Literals(["freeze", "release", "save", "discard"]);
export type FormOrder = typeof FormOrder.Type;

export const UnsavedState = Schema.Struct({
  /** In the order they became dirty. */
  forms: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      verb: Schema.NullOr(Schema.String),
      blocked: Schema.Boolean,
    }),
  ),
  saving: Schema.Boolean,
});
export type UnsavedState = typeof UnsavedState.Type;

interface State {
  readonly dirty: ReadonlyArray<{ readonly name: string; readonly verb: string | null }>;
  readonly blocked: ReadonlyArray<string>;
  readonly turns: ReadonlyArray<string>;
}

const without = (names: ReadonlyArray<string>, name: string) =>
  names.filter((each) => each !== name);

const stateOf = ({ dirty, blocked, turns }: State): UnsavedState => ({
  forms: dirty.map((form) => ({ ...form, blocked: blocked.includes(form.name) })),
  saving: turns.length > 0,
});

/**
 * Every form on the page with unsaved changes, for the one pill that saves and discards them. Two
 * forms can share a revision, which the first save moves, so they save one at a time.
 */
export class UnsavedForms extends Context.Service<
  UnsavedForms,
  {
    readonly changes: Stream.Stream<UnsavedState>;
    /** While subscribed, the form has unsaved changes and follows what the pill asks. */
    readonly hold: (name: string, verb?: string | null) => Stream.Stream<FormOrder>;
    /** While subscribed, the form cannot be saved. */
    readonly block: (name: string) => Stream.Stream<never>;
    readonly save: (names: ReadonlyArray<string> | null) => Effect.Effect<void>;
    readonly settle: (name: string, saved?: boolean) => Effect.Effect<void>;
    readonly discard: Effect.Effect<void>;
  }
>()("panel/UnsavedForms") {
  static readonly layer = Layer.effect(
    UnsavedForms,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const state = yield* SubscriptionRef.make<State>({ dirty: [], blocked: [], turns: [] });
      const orders = new Map<string, Queue.Queue<FormOrder, Cause.Done>>();
      const settling = new Map<string, Deferred.Deferred<boolean>>();
      let refused = false;

      const patch = (change: (current: State) => Partial<State>) =>
        SubscriptionRef.update(state, (current) => ({ ...current, ...change(current) }));

      const give = (name: string, order: FormOrder) =>
        Effect.sync(() => {
          const queue = orders.get(name);
          if (queue !== undefined) Queue.offerUnsafe(queue, order);
        });

      const settle = (name: string, saved = true) =>
        Effect.suspend(() => {
          const waiting = settling.get(name);
          return waiting === undefined
            ? Effect.void
            : Effect.asVoid(Deferred.succeed(waiting, saved));
        });

      const saveInTurn = Effect.fnUntraced(function* (name: string): Effect.fn.Return<void> {
        if (refused && name === SOURCE_FORM) {
          yield* give(name, "release");
        } else if (orders.has(name)) {
          const settled = yield* Deferred.make<boolean>();
          settling.set(name, settled);
          yield* give(name, "save");
          if (!(yield* Deferred.await(settled))) refused = true;
          settling.delete(name);
        }
        const next = yield* SubscriptionRef.modify(state, (current) => {
          const turns = current.turns.slice(1);
          return [turns[0], { ...current, turns }];
        });
        if (next !== undefined) return yield* saveInTurn(next);
        refused = false;
      });

      return UnsavedForms.of({
        changes: Stream.map(SubscriptionRef.changes(state), stateOf),
        settle,
        hold: (name, verb = null) =>
          Stream.callback<FormOrder>((queue) =>
            Effect.acquireRelease(
              Effect.suspend(() => {
                orders.set(name, queue);
                return patch(({ dirty }) => ({
                  dirty: [...dirty.filter((form) => form.name !== name), { name, verb }],
                }));
              }),
              () =>
                Effect.suspend(() => {
                  orders.delete(name);
                  return patch(({ dirty }) => ({
                    dirty: dirty.filter((form) => form.name !== name),
                  })).pipe(Effect.andThen(settle(name)));
                }),
            ),
          ),
        block: (name) =>
          Stream.callback<never>(() =>
            Effect.acquireRelease(
              patch(({ blocked }) => ({ blocked: [...without(blocked, name), name] })),
              () => patch(({ blocked }) => ({ blocked: without(blocked, name) })),
            ),
          ),
        save: Effect.fn("UnsavedForms.save")(function* (names) {
          const first = yield* SubscriptionRef.modifyEffect(state, (current) => {
            const { dirty, turns } = current;
            const asked = (names ?? dirty.map(({ name }) => name)).filter(
              (name) => !turns.includes(name),
            );
            const added = [
              ...without(asked, SOURCE_FORM),
              ...asked.filter((name) => name === SOURCE_FORM),
            ];
            return Effect.forEach(added, (name) => give(name, "freeze"), {
              concurrency: 1,
              discard: true,
            }).pipe(
              Effect.as([
                turns.length === 0 ? added[0] : undefined,
                { ...current, turns: [...turns, ...added] },
              ]),
            );
          });
          if (first !== undefined) yield* Effect.forkIn(saveInTurn(first), scope);
        }, Effect.uninterruptible),
        discard: Effect.suspend(() =>
          Effect.forEach([...orders.keys()], (name) => give(name, "discard"), {
            concurrency: 1,
            discard: true,
          }),
        ),
      });
    }),
  );
}

/** Hands a form's unsaved changes to the pill while it has some. */
export const holdUnsaved = <M>(options: {
  readonly name: string;
  readonly verb?: string;
  readonly dirty: boolean;
  readonly blocked: boolean;
  readonly onOrder: (order: FormOrder) => M;
}) => {
  const { name, verb, dirty, blocked, onOrder } = options;
  return [
    dirty &&
      Subscription.make("unsaved", verb ?? null, (said) =>
        Stream.unwrap(Effect.map(UnsavedForms, ({ hold }) => hold(name, said ?? undefined))).pipe(
          Stream.map(onOrder),
        ),
      ),
    dirty &&
      blocked &&
      Subscription.make(
        "unsaved-blocked",
        Stream.unwrap(Effect.map(UnsavedForms, ({ block }) => block(name))),
      ),
  ];
};

export const followUnsaved = <M>(name: string, message: (edited: boolean) => M) =>
  Subscription.make(
    `unsaved-${name}`,
    Stream.unwrap(Effect.map(UnsavedForms, ({ changes }) => changes)).pipe(
      Stream.map(({ forms }) => forms.some((form) => form.name === name)),
      Stream.changes,
      Stream.map(message),
    ),
  );

/** Saves the named forms after any already on their way, or every form without names. */
export class SaveUnsaved extends Command.Service<SaveUnsaved>()("panel/SaveUnsaved", {
  args: { names: Schema.NullOr(Schema.Array(Schema.String)) },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = SaveUnsaved.toLayer(
    Effect.map(
      UnsavedForms,
      ({ save }) =>
        ({ names }) =>
          save(names),
    ),
  );
}

/** Lets the next form save, as this one is done. */
export class SettleUnsaved extends Command.Service<SettleUnsaved>()("panel/SettleUnsaved", {
  args: { name: Schema.String, saved: Schema.optionalKey(Schema.Boolean) },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = SettleUnsaved.toLayer(
    Effect.map(
      UnsavedForms,
      ({ settle }) =>
        ({ name, saved }) =>
          settle(name, saved),
    ),
  );
}

export class DiscardUnsaved extends Command.Service<DiscardUnsaved>()("panel/DiscardUnsaved", {
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = DiscardUnsaved.toLayer(
    Effect.map(
      UnsavedForms,
      ({ discard }) =>
        () =>
          discard,
    ),
  );
}
