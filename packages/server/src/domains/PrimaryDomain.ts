import { Ids, Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { WriteSql } from "#store/WriteSql.ts";

import type { DomainReads } from "./DomainReads.ts";
import { invalid, selectRows } from "./DomainRows.ts";

interface PrimaryDomainsDependencies {
  readonly fetchDomain: DomainReads["fetchDomain"];
}

export const makePrimaryDomains = ({ fetchDomain }: PrimaryDomainsDependencies) => {
  /**
   * Makes `current` its unit's primary domain, returning the other domain that was primary before.
   * One that is primary by default is kept as the choice, so no later claim takes its place.
   */
  const makePrimary = Effect.fn("Domains.makePrimary")(function* (
    unit: Ids.UnitId,
    current: Gateway.Domain,
    now: number,
  ) {
    if (Str.startsWith("*.")(current.hostname)) {
      return yield* invalid(
        current.hostname,
        "Choose an exact hostname. A wildcard cannot supply ALLOCO_URL.",
      );
    }
    const sql = yield* WriteSql;
    const before = yield* selectRows({ unit });
    const primary = Arr.filter(before, (row) => row.is_primary === 1);
    if (primary.some((row) => row.id === current.id && row.primary_at !== null)) return [];
    // Keep only the current choice, even if the clock moves backwards.
    yield* sql`
      UPDATE domain_claim SET primary_at = NULL
      WHERE primary_at IS NOT NULL AND port_id IN (SELECT id FROM unit_port WHERE unit_id = ${unit})
    `;
    yield* sql`
      UPDATE domain_claim SET primary_at = ${now}, updated_at = ${now} WHERE id = ${current.id}
    `;
    const demoted = Arr.filter(primary, (row) => row.id !== current.id);
    return yield* Effect.forEach(demoted, (row) => fetchDomain(unit, row.id), { concurrency: 1 });
  });

  return { makePrimary };
};

export type PrimaryDomains = ReturnType<typeof makePrimaryDomains>;
