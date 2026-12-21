/**
 * Files in history who sent commands to a server's console, and when. Never what they sent, nor how
 * long it was: a command may hold a secret, and Activity's search reads an entry's detail.
 *
 * An entry stands for whatever its actor sends that server over the next `WINDOW`, so typing a
 * hundred commands files a handful, and the ones between cost no write at all.
 *
 * The console never waits for it: someone may be stopping a server because the disk is full, when
 * nothing can be filed. An entry that fails is logged by the node, and the next command tries again.
 */
import type { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type Authorized, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { ActionTargets } from "#access/Targets.ts";
import * as Background from "#fibers/Background.ts";

import { appendHistory } from "./reconciler/ReconcileRows.ts";

/** The panel's Activity joins entries further apart than this into one visit (`history/verbs.ts`). */
const WINDOW = Duration.toMillis(Duration.minutes(5));

/** Actors on servers remembered; past it the oldest is forgotten, and files again. */
const KEPT = 4096;

type SendProof = Authorized<
  "console.write",
  ActionTargets["console.write"],
  PrincipalLoader.Caller
>;

interface Shape {
  /** Files that the proof's actor sent the proof's server a command now, in the background. */
  readonly file: (proof: SendProof) => Effect.Effect<void>;
}

export class ConsoleSends extends Context.Service<ConsoleSends, Shape>()(
  "alloco/lifecycle/ConsoleSends",
) {}

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const scope = yield* Effect.scope;
  const filed = new Map<string, number>();

  const record = (proof: SendProof, unitId: Ids.UnitId, actor: string, at: number) =>
    authorizer.record(proof, () =>
      Effect.map(
        appendHistory({ unitId, actor, verb: "unit.console.sent", detail: {}, at }),
        (event) => ({ result: undefined, events: [event] }),
      ),
    );

  const file: Shape["file"] = Effect.fnUntraced(function* (proof) {
    const at = yield* Clock.currentTimeMillis;
    const { unit } = proof.targets;
    const actor = PrincipalLoader.actorKey(proof.actor);
    const key = `${unit} ${actor}`;
    const last = filed.get(key);
    // A clock set back must not silence an actor until it catches up.
    if (last !== undefined && at >= last && at - last < WINDOW) return;
    filed.delete(key);
    filed.set(key, at);
    const oldest = filed.keys().next().value;
    if (filed.size > KEPT && oldest !== undefined) filed.delete(oldest);
    yield* record(proof, unit, actor, at).pipe(
      Effect.catchCause((cause) => {
        if (filed.get(key) === at) filed.delete(key);
        return Effect.logWarning(
          "a console command was not filed in history",
          {
            unitId: unit,
            actor,
          },
          cause,
        );
      }),
      // A node shutting down still files what was sent.
      Background.forkIn(scope, { uninterruptible: true }),
    );
  });

  return ConsoleSends.of({ file });
});

export const layer = Layer.effect(ConsoleSends, make);
