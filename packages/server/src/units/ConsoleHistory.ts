/**
 * Files in history who sent which command to a server's console. Only its first word, as the rest
 * may be a secret, and no word where the console is off. The console never waits for it: somebody
 * may be stopping a server because the disk is full, when nothing can be filed.
 */
import type { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type Authorized, Authorizer, type ActionTargets } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import { ReadSql } from "#store/ReadSql.ts";

/** The same command by the same actor files once in this long, which the panel shows as one visit. */
const WINDOW = Duration.toMillis(Duration.minutes(5));
const WORD_MAX = 64;
/** Commands remembered; past it the oldest is forgotten, and files again. */
const KEPT = 4096;

type SendProof = Authorized<
  "console.write",
  ActionTargets["console.write"],
  PrincipalLoader.Caller
>;

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const scope = yield* Effect.scope;
  const filed = new Map<string, number>();

  const record = (proof: SendProof, unitId: Ids.UnitId, word: string, at: number) =>
    authorizer.record(
      proof,
      Effect.fnUntraced(function* () {
        const sql = yield* ReadSql;
        const consoleOn = yield* sql`
          SELECT 1 FROM unit u JOIN effective_spec s ON s.id = u.applied_spec_id
          WHERE u.id = ${unitId} AND u.observed_unconfirmed = 0
            AND json_extract(s.spec_json, '$.console') = 1
        `;
        const detail = word !== "" && consoleOn.length > 0 ? { command: word } : {};
        const actor = PrincipalLoader.actorKey(proof.actor);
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

  /** Files, in the background, that the proof's actor sent the proof's server `line` now. */
  const file = Effect.fnUntraced(function* (proof: SendProof, line: MaskedText) {
    const at = yield* Clock.currentTimeMillis;
    const { unit } = proof.targets;
    const first = line.trim().split(/\s/u, 1)[0] ?? "";
    const word = Array.from(first).slice(0, WORD_MAX).join("");
    const key = `${unit} ${PrincipalLoader.actorKey(proof.actor)} ${word}`;
    const last = filed.get(key);
    // A clock set back must not silence an actor until it catches up.
    if (last !== undefined && at >= last && at - last < WINDOW) return;
    filed.delete(key);
    filed.set(key, at);
    const [oldest = key] = filed.keys();
    if (filed.size > KEPT) filed.delete(oldest);
    yield* record(proof, unit, word, at).pipe(
      Effect.catchCause((cause) => {
        if (filed.get(key) === at) filed.delete(key);
        return Effect.logWarning("a console command was not filed in history", { unit }, cause);
      }),
      // A node shutting down still files what was sent.
      Background.forkIn(scope, { uninterruptible: true }),
    );
  });

  return { file };
});

export class ConsoleHistory extends Context.Service<ConsoleHistory, Effect.Success<typeof make>>()(
  "alloco/units/ConsoleHistory",
) {}

export const layer = Layer.effect(ConsoleHistory, make);
