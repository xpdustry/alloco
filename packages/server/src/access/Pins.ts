/** What each person pinned in the panel, kept on their account so it follows them everywhere. */
import { Access, Ids, type Pins as Wire } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Forbidden } from "./AccessErrors.ts";
import { Authorizer } from "./Authorizer.ts";
import type { Caller, Principal } from "./PrincipalLoader.ts";
import * as Writes from "./Writes.ts";

const PinRow = Schema.Struct({
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
  path: Schema.NullOr(Schema.String),
});

type Person = Extract<Caller, { readonly kind: "person" }>;

export const hasPins = (actor: Caller): actor is Person => actor.kind === "person";

export const pinsOf = Effect.fn("Pins.of")(function* (actor: Person) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT project_id AS projectId, unit_id AS unitId, path FROM pin
    WHERE person_id = ${actor.personId} ORDER BY seq
  `.pipe(Rows.all(PinRow));
  return {
    projects: rows.flatMap(({ projectId }) => projectId ?? []),
    files: rows.flatMap(({ path, unitId }) =>
      unitId === null || path === null ? [] : [{ unitId, path }],
    ),
  };
});

export const list = (principal: Principal) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fn("Pins.list")(function* ({ actor }) {
        if (hasPins(actor)) return yield* pinsOf(actor);
        return yield* Forbidden.make({
          action: "pin.list",
          reason: "Sign in to see your pins. Tokens have none.",
          missing: [{ kind: "person" }],
        });
      }),
    ),
  );

export const update = (principal: Principal, { pin, pinned }: Wire.PinUpdate) => {
  const [project, unit, path] =
    "projectId" in pin ? [pin.projectId, null, null] : [null, pin.unitId, pin.path];
  const scope =
    "projectId" in pin ? Access.projectScope(pin.projectId) : Access.unitScope(pin.unitId);
  return Authorizer.use((authorizer) =>
    authorizer.run(
      principal,
      "pin.update",
      { scope },
      Effect.fn("Pins.update")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const person = actor.personId;
        yield* pinned
          ? sql`
            INSERT INTO pin (person_id, project_id, unit_id, path)
            VALUES (${person}, ${project}, ${unit}, ${path}) ON CONFLICT DO NOTHING
          `
          : sql`
            DELETE FROM pin WHERE person_id = ${person} AND project_id IS ${project}
              AND unit_id IS ${unit} AND path IS ${path}
          `;
        const changed = yield* Writes.changed("pins", `person:${person}`, null);
        return { result: undefined, events: [changed] };
      }),
    ),
  );
};
