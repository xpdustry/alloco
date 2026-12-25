import { Ids, Gateway } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { KeyRing } from "#store/KeyRing.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import { GatewayCertificates } from "./Certificates.ts";
import {
  type HttpRow,
  httpDomainOf,
  type DomainRow,
  directDomainOf,
  type Where,
  selectRows,
  selectHttpRows,
} from "./DomainRows.ts";

interface DomainReadsDependencies {
  readonly checkedAt: ReadonlyMap<Ids.DomainClaimId, number>;
}

export const makeDomainReads = Effect.fnUntraced(function* ({
  checkedAt,
}: DomainReadsDependencies) {
  const keyRing = yield* KeyRing;
  const certificates = yield* GatewayCertificates;

  /** The value of the organisation's own TXT record, the same for as long as the node keeps its key. */
  const zoneTokenOf = (org: Ids.OrgId) =>
    Effect.map(keyRing.hmac("alloco/domain-zone", org), Str.slice(0, 32));

  const toHttp = (row: HttpRow) =>
    Effect.zipWith(
      certificates.of(row.hostname),
      zoneTokenOf(row.organisation_id),
      (observed, zoneToken) =>
        httpDomainOf(row, { observed, zoneToken, checkedAt: checkedAt.get(row.id) }),
    );

  const toDomain = (row: DomainRow): Effect.Effect<Gateway.Domain> =>
    row.kind === "direct" ? Effect.succeed(directDomainOf(row)) : toHttp(row);

  const selectDomains = (where: Where) =>
    Effect.flatMap(selectRows(where), (rows) => Effect.forEach(rows, toDomain, { concurrency: 1 }));

  const fetchDomain = (unit: Ids.UnitId, id: Ids.DomainClaimId) =>
    selectRows({ unit, id }).pipe(
      Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
      Effect.flatMap(toDomain),
    );

  const fetchHttp = (where: Where & { readonly id: Ids.DomainClaimId }) =>
    selectHttpRows(where).pipe(
      Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: where.id }))),
      Effect.flatMap(toHttp),
    );

  return { selectDomains, fetchDomain, zoneTokenOf, fetchHttp, toHttp };
});

export type DomainReads = Effect.Success<ReturnType<typeof makeDomainReads>>;
