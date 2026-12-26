/**
 * Files in history who sent which commands to a server's console, and when. Only a command's first
 * word: what follows may hold a secret, and Activity's search reads an entry's detail. A server
 * whose console is off never reads what it is sent, so its entries hold no word at all.
 *
 * An entry stands for each time its actor sends that server the same command over the next `WINDOW`,
 * so repeating one a hundred times files a handful, and the ones between cost no write at all.
 *
 * The console never waits for it: someone may be stopping a server because the disk is full, when
 * nothing can be filed. An entry that fails is logged by the node, and the next command tries again.
 */
import type { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ActionTargets } from "#access/ActionTargets.ts";
import { type Authorized, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";

import { appendHistory } from "./reconciler/ReconcileRows.ts";

/** The panel's Activity joins entries further apart than this into one visit (`history/verbs.ts`). */
const WINDOW = Duration.toMillis(Duration.minutes(5));

/** What a first word keeps: a line without spaces may run to thousands of characters. */
const WORD_MAX = 64;

/** Commands of actors on servers remembered; past it the oldest is forgotten, and files again. */
const KEPT = 4096;

type SendProof = Authorized<
  "console.write",
  ActionTargets["console.write"],
  PrincipalLoader.Caller
>;

interface Shape {
  /** Files that the proof's actor sent the proof's server `line` now, in the background. */
  readonly file: (proof: SendProof, line: MaskedText) => Effect.Effect<void>;
}

export class ConsoleSends extends Context.Service<ConsoleSends, Shape>()(
  "alloco/units/ConsoleSends",
) {}

/** `null` for a blank line. */
const firstWord = (line: string) => {
  const word = line.trim().split(/\s/u, 1)[0] ?? "";
  return word === "" ? null : Array.from(word).slice(0, WORD_MAX).join("");
};

/**
 * Whether the server runs with its console on: only then does a command reach it. Only what its
 * container was made with says so: one taken over as it was found has no applied configuration,
 * and what is wanted next may differ from it.
 */
const consoleOn = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT 1 FROM unit u JOIN effective_spec s ON s.id = u.applied_spec_id
    WHERE u.id = ${unitId} AND u.observed_unconfirmed = 0
      AND json_extract(s.spec_json, '$.console') = 1
  `;
  return rows.length > 0;
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const scope = yield* Effect.scope;
  const filed = new Map<string, number>();

  const record = (
    proof: SendProof,
    unitId: Ids.UnitId,
    actor: string,
    command: string | null,
    at: number,
  ) =>
    authorizer.record(
      proof,
      Effect.fnUntraced(function* () {
        const detail = command !== null && (yield* consoleOn(unitId)) ? { command } : {};
        const event = yield* appendHistory({
          unitId,
          actor,
          verb: "unit.console.sent",
          detail,
          at,
        });
        return { result: undefined, events: [event] };
      }),
    );

  const file: Shape["file"] = Effect.fnUntraced(function* (proof, line) {
    const at = yield* Clock.currentTimeMillis;
    const { unit } = proof.targets;
    const actor = PrincipalLoader.actorKey(proof.actor);
    const command = firstWord(line);
    const key = `${unit} ${actor} ${command ?? ""}`;
    const last = filed.get(key);
    // A clock set back must not silence an actor until it catches up.
    if (last !== undefined && at >= last && at - last < WINDOW) return;
    filed.delete(key);
    filed.set(key, at);
    const oldest = filed.keys().next().value;
    if (filed.size > KEPT && oldest !== undefined) filed.delete(oldest);
    yield* record(proof, unit, actor, command, at).pipe(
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
