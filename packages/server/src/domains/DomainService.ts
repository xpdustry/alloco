import { Access, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { fetchUnit, unitIn } from "#catalog/UnitRows.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type StoreFailure, NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";

import { makeClaimRules } from "./ClaimRules.ts";
import { makeDirectDomains } from "./DirectDomains.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { makeDomainChecks } from "./DomainChecks.ts";
import { type ClaimFailure, makeDomainClaims } from "./DomainClaims.ts";
import { makeDomainEvidence } from "./DomainEvidence.ts";
import { makeDomainReads } from "./DomainReads.ts";
import * as DomainRoutes from "./DomainRoutes.ts";
import type { PrimaryChange } from "./DomainRows.ts";
import { makeDomainSweeps } from "./DomainSweeps.ts";
import { makeDomainVerification } from "./DomainVerification.ts";
import * as Hostnames from "./Hostnames.ts";
import { makePanelHostname } from "./PanelHostname.ts";
import { makePrimaryDomains } from "./PrimaryDomain.ts";

interface Shape {
  readonly list: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<
    Seen<ReadonlyArray<Gateway.Domain>> & { readonly routedPortIds: ReadonlyArray<Ids.PortId> },
    ReadFailure<Forbidden | NotFound>
  >;
  /**
   * Claims a hostname on an HTTP port in `waiting_for_dns` state and queues an immediate DNS
   * verification check; a hostname the organisation's approved domains cover is verified and
   * served at once, unless another organisation's proof or another project's claim stands in its
   * way, or Cloudflare has yet to say whether it does. On any other port, claims a `direct` domain, asks Cloudflare at once
   * whether its integration's zone is active, and returns the domain as that left it: holding its
   * hostname with a DNS record pass queued, or waiting, its `dns` saying what for.
   */
  readonly claim: (
    principal: Principal,
    unit: Ids.UnitId,
    input: Gateway.DomainClaim,
  ) => Effect.Effect<
    { readonly domain: Gateway.Domain; readonly primary: PrimaryChange },
    RunFailure<ClaimFailure>
  >;
  readonly update: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
    input: Gateway.DomainUpdate,
  ) => Effect.Effect<Gateway.Domain, RunFailure<ClaimFailure>>;
  readonly release: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<PrimaryChange, RunFailure<NotFound>>;
  /**
   * Checks an `http` domain's DNS now, within bounded time, and returns it as the check left it:
   * its `lastCheck` says what was asked and found. Also queues a pass over provisioned records. A
   * `direct` domain that waits has Cloudflare asked about its zone now; one that holds its
   * hostname goes back to `pending` when its records are in `conflict` or `failed`.
   */
  readonly retry: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.Domain, RunFailure<NotFound>>;
  /**
   * Checks DNS and ownership for `id` and records what it found as `lastCheck`. Activates waiting
   * claims (deleting competing unverified claims); updates `dnsWarning` on active claims without
   * removing their route. A lookup that fails is part of what it found, never a failure of the check.
   */
  readonly checkDns: (
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.AcmeState, NotFound | StoreFailure | CommitFailure>;
  /**
   * Checks all `waiting_for_dns` claims, and every `direct` claim waiting for its zone, and returns
   * how many `http` claims transitioned to `active`.
   */
  readonly checkWaiting: Effect.Effect<number, StoreFailure | CommitFailure>;
  /** Checks all `active` claims and returns how many carry a `dnsWarning`. */
  readonly checkServed: Effect.Effect<number, StoreFailure | CommitFailure>;
  /**
   * Needs `node: full`. Reserves the panel hostname, with the DNS integration and origin lock asked
   * (omitted ones are kept, all cleared with the hostname); fails with `Conflict` if a claim that
   * holds its hostname overlaps it.
   */
  readonly setPanelHostname: (
    principal: Principal,
    input: Gateway.PanelHostname,
  ) => Effect.Effect<number, RunFailure<Conflict | Invalid | NotFound>>;
  readonly panelHostname: Effect.Effect<string | null>;
  /**
   * Needs `node: full`. Verifies one waiting `http` claim without proof and serves it at once,
   * whatever its DNS says, recording who did. Fails with `Conflict` when another project holds an
   * overlapping name or another organisation has proven the hostname's zone.
   */
  readonly verify: (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) => Effect.Effect<Gateway.Domain, RunFailure<ClaimFailure>>;
  readonly orgVerification: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Gateway.OrgDomainVerification>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Needs `node: full`. Replaces the organisation's approved domains, recording who did. Claims
   * already verified stay so whatever was removed.
   */
  readonly setOrgVerification: (
    principal: Principal,
    org: Ids.OrgId,
    input: Gateway.OrgDomainVerificationUpdate,
  ) => Effect.Effect<Gateway.OrgDomainVerification, RunFailure<Conflict | Invalid | NotFound>>;
  /**
   * Needs `node: full`. Forgets a zone the organisation proved; claims already verified through
   * it stay.
   */
  readonly revokeZone: (
    principal: Principal,
    org: Ids.OrgId,
    zone: string,
  ) => Effect.Effect<void, RunFailure<NotFound>>;
  readonly settings: (
    principal: Principal,
  ) => Effect.Effect<Seen<Gateway.DomainSettings>, ReadFailure<Forbidden | NotFound>>;
  /** Needs `node: full`. */
  readonly updateSettings: (
    principal: Principal,
    input: Gateway.DomainSettingsUpdate,
  ) => Effect.Effect<Gateway.DomainSettings, RunFailure<Conflict | Invalid>>;
}

export class Domains extends Context.Service<Domains, Shape>()("alloco/domains/Domains") {}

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
  const { checkHttpClaim, checkDirectClaim } = makeClaimRules({ configured });
  const { setPanelHostname, panel } = yield* makePanelHostname;
  const due = yield* Queue.unbounded<Ids.DomainClaimId>();
  const checkSoon = (id: Ids.DomainClaimId) => Effect.asVoid(Queue.offer(due, id));
  /** When each claim was last checked since boot: a check that finds nothing new stores nothing. */
  const checkedAt = new Map<Ids.DomainClaimId, number>();
  const { selectDomains, fetchDomain, zoneTokenOf, fetchHttp, toHttp } = yield* makeDomainReads({
    checkedAt,
  });
  const { makePrimary } = makePrimaryDomains({ fetchDomain });
  const { cloudflareSeen, inspect } = yield* makeDomainEvidence({ zoneTokenOf });
  const { check, checkDns } = yield* makeDomainChecks({
    fetchHttp,
    cloudflareSeen,
    inspect,
    checkedAt,
  });
  const { checkDirect, checkMove, updateDirect, retryDirect } = yield* makeDirectDomains({
    makePrimary,
    fetchDomain,
    checkSoon,
    cloudflareSeen,
  });
  const { claim, update, release } = yield* makeDomainClaims({
    checkHttpClaim,
    checkDirectClaim,
    fetchDomain,
    checkSoon,
    checkDirect,
    checkMove,
    updateDirect,
    makePrimary,
    checkedAt,
  });
  const { verify, orgVerification, setOrgVerification, revokeZone, settings, updateSettings } =
    yield* makeDomainVerification({ toHttp, fetchHttp, zoneTokenOf, checkSoon });
  const { checkWaiting, checkServed } = yield* makeDomainSweeps({ checkDns, checkDirect, due });

  const list: Shape["list"] = (principal, unit) =>
    authorizer
      .read(principal, (viewer) =>
        Effect.gen(function* () {
          yield* viewer.require("network.read", { scope: Access.unitScope(unit) });
          yield* fetchUnit(unit);
          const value = yield* selectDomains({ unit });
          const routedPortIds = yield* DomainRoutes.routedPortIds(unit);
          return { value, routedPortIds };
        }),
      )
      .pipe(Effect.map(({ cursor, value }) => ({ cursor, ...value })));

  const retry: Shape["retry"] = Effect.fn("Domains.retry")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) {
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.unitScope(unit),
    });
    const target = yield* unitIn(proof.targets.scope);
    const current = yield* readDb.read(fetchDomain(target, id));
    if (current.kind === "direct") {
      const waits = (yield* checkDirect(id)) !== "held";
      const direct = yield* readDb.read(fetchDomain(target, id));
      return waits || direct.kind !== "direct" ? direct : yield* retryDirect(proof, target, direct);
    }
    yield* dnsRecords.retry;
    yield* check(id, true);
    return yield* readDb.read(fetchDomain(target, id));
  });

  return Domains.of({
    list,
    claim,
    update,
    release,
    retry,
    checkDns,
    checkWaiting,
    checkServed,
    setPanelHostname,
    panelHostname: Ref.get(panel),
    verify,
    orgVerification,
    setOrgVerification,
    revokeZone,
    settings,
    updateSettings,
  });
});

export const layer = (options: Options = {}) => Layer.effect(Domains, make(options));
