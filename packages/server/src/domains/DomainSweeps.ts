import { Gateway, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as DomainDirect from "./DirectClaimRows.ts";
import type { DirectDomains } from "./DirectDomains.ts";
import type { DomainChecks } from "./DomainChecks.ts";
import { ClaimIdRow } from "./DomainRows.ts";
import type { Domains } from "./DomainService.ts";

const SERVED_CHECK_EVERY = Duration.minutes(15);

type Shape = Domains["Service"];

interface DomainSweepsDependencies {
  readonly checkDns: DomainChecks["checkDns"];
  readonly checkDirect: DirectDomains["checkDirect"];
  readonly due: Queue.Dequeue<Ids.DomainClaimId>;
}

export const makeDomainSweeps = Effect.fnUntraced(function* ({
  checkDns,
  checkDirect,
  due,
}: DomainSweepsDependencies) {
  const readDb = yield* ReadDb;

  const checkAllIn = Effect.fn("Domains.checkAllIn")(function* (state: Gateway.AcmeState) {
    const ids = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT id FROM domain_claim WHERE kind = 'http' AND acme_state = ${state} ORDER BY id
        `.pipe(Rows.all(ClaimIdRow)),
      ),
    );
    return yield* Effect.forEach(
      ids,
      ({ id }) =>
        checkDns(id).pipe(Effect.catchTags({ NotFound: () => Effect.succeed("gone" as const) })),
      { concurrency: 4 },
    );
  });

  const checkServed: Shape["checkServed"] = Effect.gen(function* () {
    yield* checkAllIn("active");
    return yield* readDb.read(
      ReadSql.use((sql) =>
        Rows.count(sql`
          SELECT count(*) AS count FROM domain_claim WHERE kind = 'http' AND dns_lost_at IS NOT NULL
        `),
      ),
    );
  });

  const checkWaiting: Shape["checkWaiting"] = Effect.gen(function* () {
    const states = yield* checkAllIn("waiting_for_dns");
    const direct = yield* readDb.read(DomainDirect.waiting);
    yield* Effect.forEach(direct, ({ id }) => checkDirect(id), { concurrency: 4, discard: true });
    return Arr.filter(states, (state) => state === "active").length;
  });

  // These loops outlive the span this layer is built under: each round starts its own trace, or
  // every check the node ever runs would join one endless trace.
  yield* checkServed.pipe(
    Effect.withSpan("Domains.checkServed", { root: true }),
    Effect.catchCause((cause) => Effect.logWarning("active domain DNS check failed", cause)),
    Effect.delay(SERVED_CHECK_EVERY),
    Loops.forever,
    Background.forkScoped,
  );

  const checkQueued = Effect.fn("Domains.checkQueued", { root: true })(function* (
    id: Ids.DomainClaimId,
  ) {
    if ((yield* checkDirect(id)) === null) yield* checkDns(id);
  });

  yield* Queue.take(due).pipe(
    Effect.flatMap((id) => Effect.ignore(checkQueued(id))),
    Loops.forever,
    Background.forkScoped,
  );

  return { checkWaiting, checkServed };
});
