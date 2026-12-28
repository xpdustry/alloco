/** What each person pinned in the panel, kept on their account so it follows them everywhere. */
import { Access, Ids, type Pins as Wire } from "@alloco/contract";
import * as Drafts from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Forbidden } from "./AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "./Authorizer.ts";
import type * as PrincipalLoader from "./PrincipalLoader.ts";

type Listed = typeof Wire.Pinned.Type;

interface Shape {
  /** The caller's own pins, or those of whoever they view as. */
  readonly list: (
    principal: PrincipalLoader.Principal,
  ) => Effect.Effect<Seen<Listed>, ReadFailure<Forbidden>>;
  /** Pins or unpins one thing the caller can see; does nothing if it already is as asked. */
  readonly update: (
    principal: PrincipalLoader.Principal,
    input: Wire.PinUpdate,
  ) => Effect.Effect<void, RunFailure>;
}

export class Pins extends Context.Service<Pins, Shape>()("alloco/access/Pins") {}

const PinRow = Schema.Struct({
  project_id: Schema.NullOr(Ids.ProjectId),
  unit_id: Schema.NullOr(Ids.UnitId),
  path: Schema.NullOr(Schema.String),
});

type Person = Extract<PrincipalLoader.Caller, { readonly kind: "person" }>;

/** Whether `actor` has pins: a signed-in person does, a token none. */
export const hasPins = (actor: PrincipalLoader.Caller): actor is Person => actor.kind === "person";

export const pinsOf = Effect.fn("Pins.of")(function* (actor: Person) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT project_id, unit_id, path FROM pin
    WHERE person_id = ${actor.personId} ORDER BY seq
  `.pipe(Rows.all(PinRow));
  return {
    projects: Arr.flatMap(rows, (row) => (row.project_id === null ? [] : [row.project_id])),
    files: Arr.flatMap(rows, (row) =>
      row.unit_id === null || row.path === null ? [] : [{ unitId: row.unit_id, path: row.path }],
    ),
  };
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const list: Shape["list"] = (principal) =>
    authorizer.read(
      principal,
      Effect.fn("Pins.list")(function* ({ actor }) {
        if (!hasPins(actor)) {
          return yield* Forbidden.make({
            action: "pin.list",
            reason: "Sign in to see your pins. Tokens have none.",
            missing: [{ kind: "person" }],
          });
        }
        return yield* pinsOf(actor);
      }),
    );

  const update: Shape["update"] = (principal, { pin, pinned }) =>
    authorizer.run(
      principal,
      "pin.update",
      {
        scope:
          "projectId" in pin ? Access.projectScope(pin.projectId) : Access.unitScope(pin.unitId),
      },
      Effect.fn("Pins.update")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const person = actor.personId;
        if (pinned) {
          yield* "projectId" in pin
            ? sql`
                INSERT INTO pin (person_id, project_id) VALUES (${person}, ${pin.projectId})
                ON CONFLICT DO NOTHING
              `
            : sql`
                INSERT INTO pin (person_id, unit_id, path)
                VALUES (${person}, ${pin.unitId}, ${pin.path})
                ON CONFLICT DO NOTHING
              `;
        } else {
          yield* "projectId" in pin
            ? sql`DELETE FROM pin WHERE person_id = ${person} AND project_id = ${pin.projectId}`
            : sql`
                DELETE FROM pin
                WHERE person_id = ${person} AND unit_id = ${pin.unitId} AND path = ${pin.path}
              `;
        }
        const now = yield* Clock.currentTimeMillis;
        return {
          result: undefined,
          events: [
            Drafts.resourceChanged({
              scope: `person:${person}`,
              resourceId: null,
              revision: null,
              kind: "pins",
              now,
            }),
          ],
        };
      }),
    );

  return Pins.of({ list, update });
});

export const layer = Layer.effect(Pins, make);
