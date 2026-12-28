import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { fetchUnit, unitIn } from "#catalog/UnitRows.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { makeClaimRules } from "./ClaimRules.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { makeDomainChecks } from "./DomainChecks.ts";
import { makeDomainClaims } from "./DomainClaims.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import { makeDomainVerification } from "./DomainVerification.ts";
import * as Hostnames from "./Hostnames.ts";

export interface Options {
  /** Additional panel hostnames from `ALLOCO_ORIGINS` reserved alongside `settings.panelHostname`. */
  readonly panelHostnames?: ReadonlyArray<string>;
}

const reservedOf = (hostnames: ReadonlyArray<string>) =>
  Arr.flatMap(hostnames, (input) => {
    const checked = Hostnames.check(input);
    return "problem" in checked || checked.wildcard ? [] : [checked.hostname];
  });

const make = Effect.fn("Domains.make")(function* (options: Options) {
  const configured = reservedOf(options.panelHostnames ?? []);
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const dnsRecords = yield* DnsRecords;
  const rules = makeClaimRules({ configured });
  const due = yield* Queue.unbounded<Ids.DomainClaimId>();
  const checkSoon = (id: Ids.DomainClaimId) => Effect.asVoid(Queue.offer(due, id));
  const checks = yield* makeDomainChecks();
  const { claim, update, release, checkDirect, retryDirect } = yield* makeDomainClaims({
    rules,
    checks,
    checkSoon,
  });
  const verification = yield* makeDomainVerification({ checks, checkSoon });
  const { checkWaiting, checkServed } = yield* checks.startSweeps(checkDirect, due);

  const list = (principal: Principal, unit: Ids.UnitId) =>
    authorizer
      .read(principal, (viewer) =>
        Effect.gen(function* () {
          yield* viewer.require("network.read", { scope: Access.unitScope(unit) });
          yield* fetchUnit(unit);
          const value = yield* checks.selectDomains({ unit });
          const routedPortIds = yield* DomainRoutes.routedPortIds(unit);
          return { value, routedPortIds };
        }),
      )
      .pipe(Effect.map(({ cursor, value }) => ({ cursor, ...value })));

  /**
   * Checks an `http` domain's DNS now, within bounded time, and returns it as the check left it:
   * its `lastCheck` says what was asked and found. Also queues a pass over provisioned records. A
   * `direct` domain that waits has Cloudflare asked about its zone now; one that holds its
   * hostname goes back to `pending` when its records are in `conflict` or `failed`.
   */
  const retry = Effect.fn("Domains.retry")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) {
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.unitScope(unit),
    });
    const target = yield* unitIn(proof.targets.scope);
    const current = yield* readDb.read(checks.fetchDomain(target, id));
    if (current.kind === "direct") {
      const waits = (yield* checkDirect(id)) !== "held";
      const direct = yield* readDb.read(checks.fetchDomain(target, id));
      return waits || direct.kind !== "direct" ? direct : yield* retryDirect(proof, target, direct);
    }
    yield* dnsRecords.retry;
    yield* checks.check(id, true);
    return yield* readDb.read(checks.fetchDomain(target, id));
  });

  return {
    list,
    claim,
    update,
    release,
    retry,
    checkDns: checks.checkDns,
    checkWaiting,
    checkServed,
    ...verification,
  };
});

type Shape = Effect.Success<ReturnType<typeof make>>;

export class Domains extends Context.Service<Domains, Shape>()("alloco/domains/Domains") {}

export const layer = (options: Options = {}) => Layer.effect(Domains, make(options));
