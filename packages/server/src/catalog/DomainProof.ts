/**
 * What stands for a hostname's ownership besides a claim's own TXT record: a zone its organisation
 * proved, a Cloudflare zone its organisation holds, a node admin's exemption, or the node's
 * `first_claim_wins` policy. None of them reaches into what another organisation has shown to be
 * its own: a zone it proved, or one Cloudflare calls active in its integration's account.
 *
 * Naming a zone in an integration shows nothing: anyone may add any name to a Cloudflare account
 * as a `pending` zone and mint a token that reads it. What counts is the status Cloudflare last
 * gave the zone through the integration's token, kept on the integration when it is saved and
 * asked again by a check it could decide:
 * - `active` keeps exemptions and `first_claim_wins` out of the zone, however old the answer: it
 *   is asked again once older than `ACTIVE_FRESH_MS`, and an answer that cannot be had leaves it
 *   standing;
 * - any other status, or `unseen` once the token read no such zone, keeps nothing out, but only
 *   for `RECHECK_MS`: the zone may have become active since, so an older one is no answer;
 * - no answer that still stands (none yet, or an old one that was not `active`) keeps them out
 *   until Cloudflare answers. A claim with a proof of its own waits for none of this.
 * A node admin's manual verification is theirs to give whatever an integration holds; only a
 * claim that holds the name or a proven zone of another organisation stops it.
 */
import { Access, type Events, type Gateway, Ids } from "@alloco/contract";
import type { HistoryVerbs } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Conflict, Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import * as Hostnames from "./Hostnames.ts";
import * as Zones from "./Zones.ts";

export interface Proof {
  readonly method: Gateway.VerificationMethod;
  /** The proven zone, the Cloudflare zone, or the exempt name the method rests on. */
  readonly zone: string | null;
}

/** A Cloudflare integration as it stood when read: `revision` and `credential` say whether it still is. */
export interface CloudflareZone {
  readonly id: Ids.IntegrationId;
  readonly name: string;
  readonly zone: string;
  readonly revision: number;
  readonly credential: Ids.SecretVersionId;
}

/** Another organisation's Cloudflare integration whose zone holds the hostname. */
export interface Rival {
  readonly id: Ids.IntegrationId;
  readonly zone: string;
  readonly credential: Ids.SecretVersionId;
  /** What Cloudflare last called the zone, `unseen` once its token read no such zone; `null` before it was asked. */
  readonly status: string | null;
  readonly seenAt: number | null;
}

/**
 * Why no claim of a hostname goes without proof of its own: another organisation proved its zone
 * (`zone`), Cloudflare holds it active for one (`cloudflare`), or Cloudflare has yet to say, of an
 * integration that names it, whether it does now (`unanswered`).
 */
export interface Foreign {
  readonly by: "zone" | "cloudflare" | "unanswered";
  readonly detail: string;
}

export interface Facts {
  /** The hostname's zone; `null` when the hostname is a public suffix. */
  readonly zone: string | null;
  /** Whether the organisation proved `zone` at its apex. */
  readonly proven: boolean;
  /** Why no claim of the hostname goes without proof of its own, as things stood when the facts were read. */
  readonly foreign: Foreign | null;
  /** Every other organisation's Cloudflare integration whose zone holds the hostname, whatever its status. */
  readonly rivals: ReadonlyArray<Rival>;
  /** The exempt name covering the hostname, `null` for an exemption of the whole organisation. */
  readonly exemption: Option.Option<string | null>;
  /** The organisation's own Cloudflare zones holding the hostname, the claim's attached one first. */
  readonly cloudflare: ReadonlyArray<CloudflareZone>;
}

const ZoneRow = Schema.Struct({ organisation_id: Ids.OrgId });
const ProvenRow = Schema.Struct({ zone: Schema.String, verified_at: Schema.Int });
const CloudflareRow = Schema.Struct({
  id: Ids.IntegrationId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  address: Schema.String,
  revision: Schema.Int,
  credential: Ids.SecretVersionId,
  zone_status: Schema.NullOr(Schema.String),
  zone_status_at: Schema.NullOr(Schema.Int),
});
const OverrideRow = Schema.Struct({
  exempt: Schema.Literals(["none", "all", "listed"]),
  hostnames: Schema.fromJsonString(Schema.Array(Schema.String)),
  revision: Schema.Int,
  updated_at: Schema.Int,
});

interface Override {
  readonly exempt: Gateway.DomainExemption;
  readonly hostnames: ReadonlyArray<string>;
  /** `0` until an exemption was first set. */
  readonly revision: number;
  readonly updatedAt: number | null;
}

const NO_OVERRIDE: Override = { exempt: "none", hostnames: [], revision: 0, updatedAt: null };

export const overrideOf = (org: Ids.OrgId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT exempt, hostnames_json AS hostnames, revision, updated_at
      FROM domain_verification_override WHERE organisation_id = ${org}
    `.pipe(
      Rows.oneOption(OverrideRow),
      Effect.map(
        Option.match({
          onNone: () => NO_OVERRIDE,
          onSome: (row): Override => ({
            exempt: row.exempt,
            hostnames: row.hostnames,
            revision: row.revision,
            updatedAt: row.updated_at,
          }),
        }),
      ),
    ),
  );

export const zonesOf = (org: Ids.OrgId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT zone, verified_at FROM domain_zone WHERE organisation_id = ${org} ORDER BY zone
    `.pipe(
      Rows.all(ProvenRow),
      Effect.map(
        Arr.map((row): Gateway.ProvenZone => ({
          zone: row.zone,
          verifiedAt: DateTime.makeUnsafe(row.verified_at),
        })),
      ),
    ),
  );

/** Records `zone` as proven by `org`; `false` when an organisation already holds it. */
export const recordZone = (zone: string, org: Ids.OrgId, now: number) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      sql`
        INSERT INTO domain_zone (zone, organisation_id, verified_at)
        VALUES (${zone}, ${org}, ${now})
        ON CONFLICT (zone) DO NOTHING
        RETURNING zone
      `,
      (rows) => rows.length > 0,
    ),
  );

/** Forgets that `org` proved `zone`; `false` when it had not. */
export const revokeZone = (org: Ids.OrgId, zone: string) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      sql`DELETE FROM domain_zone WHERE zone = ${zone} AND organisation_id = ${org} RETURNING zone`,
      (rows) => rows.length > 0,
    ),
  );

const exemptionOf = (override: Override, hostname: string): Option.Option<string | null> => {
  if (override.exempt === "all") return Option.some(null);
  if (override.exempt === "none") return Option.none();
  return Option.fromUndefinedOr(Zones.covering(override.hostnames, hostname));
};

/** The status of a zone delegated to Cloudflare, in Cloudflare's own word. */
const ACTIVE = "active";
/** Recorded once an integration's token reads no zone of its name. */
export const UNSEEN = "unseen";
/** How long Cloudflare's `active` stands before a check asks again. */
const ACTIVE_FRESH_MS = 5 * 60_000;
/**
 * How long any other answer stands, and how soon Cloudflare is asked again through another
 * organisation's token whatever came of the last question.
 */
const RECHECK_MS = 60_000;
/** Most rivals one check asks Cloudflare about: the rest are asked by the next. */
const MAX_RIVALS_ASKED = 4;

/** Whether what Cloudflare last said of `rival`'s zone still stands at `now`, without asking again. */
const stands = (rival: Rival, now: number) =>
  rival.seenAt !== null &&
  now - rival.seenAt < (rival.status === ACTIVE ? ACTIVE_FRESH_MS : RECHECK_MS);

/**
 * Why no claim of a name in `zone` goes without proof of its own at `now`: the zone another
 * organisation proved, else a rival's zone Cloudflare called active, else a rival Cloudflare has
 * no standing answer about.
 */
export const foreignOf = (
  provenElsewhere: boolean,
  zone: string | null,
  rivals: ReadonlyArray<Rival>,
  now: number,
): Foreign | null => {
  if (provenElsewhere) return { by: "zone", detail: `Another organisation has proven ${zone}.` };
  const active = Arr.findFirst(rivals, (rival) => rival.status === ACTIVE);
  if (Option.isSome(active)) {
    return {
      by: "cloudflare",
      detail: `Another organisation's Cloudflare integration holds ${active.value.zone} active.`,
    };
  }
  return Option.match(
    Arr.findFirst(rivals, (rival) => !stands(rival, now)),
    {
      onNone: () => null,
      onSome: (open): Foreign => ({
        by: "unanswered",
        detail: `Another organisation's Cloudflare integration names ${open.zone}, and Cloudflare has not said whether it holds it now.`,
      }),
    },
  );
};

const proofless = (facts: Facts, policy: Gateway.DomainVerificationPolicy) =>
  Option.isSome(facts.exemption) || policy === "first_claim_wins";

/**
 * What a waiting claim is told of `facts.foreign`. A question Cloudflare has yet to answer is no
 * news to a claim that could not go without proof whatever the answer.
 */
export const hindrance = (facts: Facts, policy: Gateway.DomainVerificationPolicy) => {
  const { foreign } = facts;
  if (foreign === null) return null;
  if (foreign.by !== "unanswered") return `${foreign.detail} This claim needs a proof of its own.`;
  return proofless(facts, policy)
    ? `${foreign.detail} alloco asks again within a minute; a proof of the claim's own, such as its TXT record, waits for no such answer.`
    : null;
};

const bySeen = Order.mapInput(Order.Number, (rival: Rival) => rival.seenAt ?? -1);

/**
 * The rivals whose zone Cloudflare is asked about before `facts` decide a waiting claim that
 * could otherwise go without proof: a few of those whose last answer no longer stands, the
 * longest unanswered first, leaving out any asked less than `RECHECK_MS` before `now` (`askedAt`).
 */
export const unsettled = (
  facts: Facts,
  policy: Gateway.DomainVerificationPolicy,
  now: number,
  askedAt: ReadonlyMap<Ids.IntegrationId, number>,
): ReadonlyArray<Rival> => {
  if (facts.proven || facts.foreign?.by === "zone" || !proofless(facts, policy)) return [];
  const open = Arr.filter(facts.rivals, (rival) => {
    const asked = askedAt.get(rival.id);
    return !stands(rival, now) && (asked === undefined || now - asked >= RECHECK_MS);
  });
  return Arr.take(Arr.sort(open, bySeen), MAX_RIVALS_ASKED);
};

/**
 * Keeps what Cloudflare said of an integration's zone when asked at `at`, unless the integration
 * changed since it was read or keeps an answer to a later question.
 */
export const recordZoneStatus = (
  asked: Pick<Rival, "id" | "zone" | "credential">,
  status: string,
  at: number,
) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      UPDATE integration SET zone_status = ${status}, zone_status_at = ${at}
      WHERE id = ${asked.id} AND address = ${asked.zone}
        AND credential_secret_version_id = ${asked.credential}
        AND (zone_status_at IS NULL OR zone_status_at <= ${at})
    `,
  );

const byReach = (attached: Ids.IntegrationId | null) =>
  Order.combine(
    Order.mapInput(Order.Boolean, (zone: CloudflareZone) => zone.id !== attached),
    Order.mapInput(Order.flip(Order.Number), (zone: CloudflareZone) => zone.zone.length),
  );

/**
 * Reads what stands for `hostname` in `org`'s favour, and what stands against its going without
 * proof at `now`.
 */
export const factsOf = Effect.fn("DomainProof.factsOf")(function* (
  org: Ids.OrgId,
  hostname: string,
  attached: Ids.IntegrationId | null,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const zone = Zones.of(hostname);
  const holder =
    zone === null
      ? Option.none()
      : yield* sql`SELECT organisation_id FROM domain_zone WHERE zone = ${zone}`.pipe(
          Rows.oneOption(ZoneRow),
        );
  const integrations = yield* sql`
    SELECT id, organisation_id, name, address, revision,
      credential_secret_version_id AS credential, zone_status, zone_status_at
    FROM integration
    WHERE kind = 'cloudflare' AND credential_secret_version_id IS NOT NULL
    ORDER BY id
  `.pipe(Rows.all(CloudflareRow));
  const holding = Arr.filter(integrations, (row) => Zones.covers(row.address, hostname));
  const rivals = Arr.map(
    Arr.filter(holding, (row) => row.organisation_id !== org),
    (row): Rival => ({
      id: row.id,
      zone: row.address,
      credential: row.credential,
      status: row.zone_status,
      seenAt: row.zone_status_at,
    }),
  );
  const proven = Option.exists(holder, (row) => row.organisation_id === org);
  const override = yield* overrideOf(org);
  const facts: Facts = {
    zone,
    proven,
    foreign: foreignOf(Option.isSome(holder) && !proven, zone, rivals, now),
    rivals,
    exemption: exemptionOf(override, hostname),
    cloudflare: Arr.sort(
      Arr.map(
        Arr.filter(holding, (row) => row.organisation_id === org),
        (row): CloudflareZone => ({
          id: row.id,
          name: row.name,
          zone: row.address,
          revision: row.revision,
          credential: row.credential,
        }),
      ),
      byReach(attached),
    ),
  };
  return facts;
});

/**
 * Whether `seen` is still what it was when Cloudflare was asked through it: `org`'s integration,
 * unchanged since, with the same token, its zone holding `hostname`.
 */
export const stillHolds = (org: Ids.OrgId, hostname: string, seen: CloudflareZone) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      Rows.count(sql`
        SELECT count(*) AS count FROM integration
        WHERE id = ${seen.id} AND organisation_id = ${org} AND kind = 'cloudflare'
          AND address = ${seen.zone} AND revision = ${seen.revision}
          AND credential_secret_version_id = ${seen.credential}
      `),
      (same) => same === 1 && Zones.covers(seen.zone, hostname),
    ),
  );

/**
 * The proof the node's own records give a claim, with no question asked of DNS or Cloudflare.
 * `first` says no other project claimed an overlapping name before it.
 */
export const standing = (
  facts: Facts,
  policy: Gateway.DomainVerificationPolicy,
  first: boolean,
): Proof | null => {
  if (facts.proven && facts.zone !== null) return { method: "zone", zone: facts.zone };
  if (facts.foreign !== null) return null;
  if (Option.isSome(facts.exemption))
    return { method: "org_override", zone: facts.exemption.value };
  return policy === "first_claim_wins" && first ? { method: "first_claim", zone: null } : null;
};

const invalid = (detail: string) => Invalid.make({ code: "invalid_domain", detail });

const checkExempt = (input: string) => {
  const checked = Hostnames.check(input);
  if ("problem" in checked) return Effect.fail(invalid(`${input}: ${checked.problem}`));
  if (checked.wildcard) {
    return Effect.fail(
      invalid(`${input}: Name the hostname itself: it already stands for every name beneath it.`),
    );
  }
  return Zones.of(checked.hostname) === null
    ? Effect.fail(
        invalid(
          `${input}: A public suffix holds other owners' names, so it cannot be exempt. Name a domain beneath it.`,
        ),
      )
    : Effect.succeed(checked.hostname);
};

const encodeHostnames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/** Saves the exemption `input` asks for, against the revision it was read at. */
export const writeOverride = Effect.fn("DomainProof.writeOverride")(function* (
  org: Ids.OrgId,
  input: Gateway.OrgDomainVerificationUpdate,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const current = yield* overrideOf(org);
  if (current.revision !== input.revision) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The organisation's domain verification changed (revision ${current.revision}). Reload and retry.`,
    });
  }
  const asked = input.exemptHostnames ?? [];
  if (input.exempt === "listed" ? asked.length === 0 : asked.length > 0) {
    return yield* invalid(
      input.exempt === "listed"
        ? "List at least one hostname to exempt."
        : `Hostnames are listed with "listed" only.`,
    );
  }
  const checked = yield* Effect.forEach(asked, checkExempt, { concurrency: 1 });
  const hostnames = Arr.sort(Arr.dedupe(checked), Order.String);
  const json = yield* Effect.orDie(encodeHostnames(hostnames));
  yield* sql`
    INSERT INTO domain_verification_override (organisation_id, exempt, hostnames_json, updated_at)
    VALUES (${org}, ${input.exempt}, ${json}, ${now})
    ON CONFLICT (organisation_id) DO UPDATE SET exempt = excluded.exempt,
      hostnames_json = excluded.hostnames_json, revision = revision + 1,
      updated_at = excluded.updated_at
  `;
  return { before: current, after: yield* overrideOf(org) };
});

type Detail = Readonly<Record<string, string | number | boolean | null>>;

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
    ),
  ),
);

/** Files a history entry under the node, an organisation, or a unit, and returns the event announcing it. */
export const appendHistory = Effect.fn("DomainProof.appendHistory")(function* (entry: {
  readonly actor: Access.Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Detail;
  readonly at: number;
  readonly place:
    | { readonly kind: "node" }
    | { readonly kind: "org"; readonly org: Ids.OrgId }
    | { readonly kind: "unit"; readonly unit: Ids.UnitId };
}) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  const { place } = entry;
  if (place.kind === "unit") {
    yield* sql`
      INSERT INTO history_entry
        (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
      SELECT ${id}, ${entry.at}, p.organisation_id, u.project_id, u.id, ${entry.actor},
        ${entry.verb}, ${detail}
      FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${place.unit}
    `;
  } else {
    yield* sql`
      INSERT INTO history_entry (id, at, organisation_id, actor, verb, detail_json)
      VALUES (${id}, ${entry.at}, ${place.kind === "org" ? place.org : null}, ${entry.actor},
        ${entry.verb}, ${detail})
    `;
  }
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope:
      place.kind === "unit"
        ? Access.unitScope(place.unit)
        : place.kind === "org"
          ? Access.orgScope(place.org)
          : "node",
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});
