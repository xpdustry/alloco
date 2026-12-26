import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Component, Subscription } from "effect/ui";

type Waits = (receipt?: string) => boolean;

/** The answers one component was given and has not taken yet. */
export class Receipts extends Context.Service<
  Receipts,
  {
    /** Settles `taken` once the component took the answer or closed. False when it waits for none. */
    readonly hold: (receipt: string | undefined, taken: Deferred.Deferred<boolean>) => boolean;
    readonly expect: (waits: Waits) => void;
    readonly close: () => void;
  }
>()("panel/Receipts") {}

const layer = Layer.sync(Receipts, () => {
  const held = new Map<Deferred.Deferred<boolean>, string | undefined>();
  let waits: Waits = () => false;
  let closed = false;
  const settle = (taken: Deferred.Deferred<boolean>, took: boolean) => {
    held.delete(taken);
    Deferred.doneUnsafe(taken, Effect.succeed(took));
  };
  return {
    hold: (receipt, taken) => {
      if (!waits(receipt)) return false;
      held.set(taken, receipt);
      if (closed) settle(taken, false);
      return true;
    },
    expect: (next) => {
      waits = next;
      for (const [taken, receipt] of held) if (!waits(receipt)) settle(taken, true);
    },
    close: () => {
      closed = true;
      for (const taken of held.keys()) settle(taken, false);
    },
  };
});

/** Gives each instance its own receipts. One that opens or closes must not settle those of another. */
export const withReceipts = Component.provide(layer, { local: true });

/**
 * Says which `lasting` commands the model still waits for, and changes `deps` with it. A component
 * that closes while it waits did not take the answer, so a notice tells it instead.
 */
export const expecting = (deps: Subscription.Deps, waits: Waits) => [
  Subscription.direct<null, never, Receipts>(
    "receipts",
    undefined,
    null,
    (context) => Context.get(context, Receipts).close,
  ),
  Subscription.direct<null, never, Receipts>("receipts-expected", deps, null, (context) => {
    Context.get(context, Receipts).expect(waits);
    return () => {};
  }),
];
