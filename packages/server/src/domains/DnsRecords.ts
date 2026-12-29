/**
 * Keeps the DNS records Alloco provisions at Cloudflare for domains with `dns_provision`: `A` and
 * `AAAA` records, and the verification `TXT` record of an `http` domain. One pass at a time lists
 * the zones and creates, repairs and deletes what differs. A record is touched only when a
 * `dns_record` row of this database asked for it and its comment still names that row: a restored
 * copy of the database shares its installation ID with one that may have made more records.
 */
import * as NodeNet from "node:net";

import { Access, type Events, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import { CloudflareDns, type FoundRecord, type RecordInput } from "./CloudflareDns.ts";
import type { CloudflareDnsError } from "./DomainErrors.ts";
import {
  type Claim,
  domainChanged,
  fetchClaim,
  selectClaims,
  verificationOf,
} from "./DomainRows.ts";
import { NodeIdentity } from "./NodeIdentity.ts";
import * as Wakes from "./Wakes.ts";

export interface Options {
  /** How often every zone is compared again; `null` leaves it to the commits that wake a pass. */
  readonly dnsEvery?: Duration.Duration | null;
}

/** Coalesces the commits that wake one pass. */
const WAKE_DELAY = Duration.seconds(1);
/** How long a create nobody answered may still show up in the zone. */
const LATE_CREATE_MS = Duration.toMillis(Duration.days(1));

const Row = Schema.Struct({
  id: Ids.DnsRecordId,
  domainId: Ids.DomainClaimId,
  integrationId: Ids.IntegrationId,
  zoneId: Schema.String,
  /** `null` until Cloudflare's answer to the create is stored. */
  recordId: Schema.NullOr(Schema.String),
  type: Schema.Literals(["A", "AAAA", "TXT"]),
  name: Schema.String,
  createdAt: Schema.Int,
});
type Row = typeof Row.Type;

const Integration = Schema.Struct({
  id: Ids.IntegrationId,
  zone: Schema.String,
  credential: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});
type Integration = typeof Integration.Type;

type Wanted = Omit<RecordInput, "comment"> & { readonly claim: Claim };

/** Why one record could not be brought in line; its domain reports it. */
class RecordRefused extends Schema.TaggedError<RecordRefused>()("RecordRefused", {
  state: Schema.Literals(["conflict", "failed"]),
  detail: Schema.String,
}) {}

/** What the pass read has changed since: the commit that changed it woke the next pass. */
class Outdated extends Schema.TaggedError<Outdated>()("Outdated", {}) {}

const failed = (detail: string) => RecordRefused.make({ state: "failed", detail });
const conflict = (detail: string) => RecordRefused.make({ state: "conflict", detail });

const refusedBy = (error: CloudflareDnsError) => {
  const { operation, status } = error;
  const said = `Cloudflare ${status === undefined ? "could not be reached" : "refused"} (${operation}): ${error.detail}`;
  const writing = operation !== "findZone" && operation !== "listRecords";
  // Saving the token could check every permission but this one.
  return failed(
    status === 403 && writing ? `${said}. Check that the token has DNS:Edit on this zone.` : said,
  );
};

const SYNCED = { state: "synced", detail: null } as const;

const isRefused = Schema.is(RecordRefused);

/** Asks Cloudflare each thing once a pass, however it answers. */
const onceEach = <A>() => {
  const answers = new Map<string, Result.Result<A, RecordRefused>>();
  return Effect.fnUntraced(function* (key: string, ask: Effect.Effect<A, CloudflareDnsError>) {
    const answer = answers.get(key) ?? (yield* Effect.result(Effect.mapError(ask, refusedBy)));
    answers.set(key, answer);
    return yield* Effect.fromResult(answer);
  });
};

interface Zone {
  readonly id: string;
  readonly integration: Integration;
  readonly token: Redacted.Redacted<string>;
  /** Kept as Cloudflare holds them while the pass changes them. */
  readonly records: Array<FoundRecord>;
}

const proxiedOf = (claim: Claim) => claim.kind === "http" && claim.proxied;

/** The node's first IPv4 and IPv6 address, IPv6 compressed the way Cloudflare writes it. */
const addressRecords = (addresses: ReadonlyArray<string>) => {
  const v4 = addresses.find((address) => NodeNet.isIPv4(address));
  const v6 = addresses.find((address) => NodeNet.isIPv6(address));
  return [
    ...(v4 === undefined ? [] : [{ type: "A" as const, content: v4 }]),
    ...(v6 === undefined
      ? []
      : [{ type: "AAAA" as const, content: new URL(`http://[${v6}]`).hostname.slice(1, -1) }]),
  ];
};

const wantedBy = (
  claim: Claim,
  addresses: ReturnType<typeof addressRecords>,
): ReadonlyArray<Wanted> => {
  const name = claim.hostname;
  const proxied = proxiedOf(claim);
  const records = Arr.map(addresses, (address) => ({ ...address, claim, name, proxied }));
  if (claim.kind === "direct") return records;
  const proof = verificationOf(name, claim.token);
  const content = `"${proof.value}"`;
  return [...records, { claim, type: "TXT", name: proof.name, content, proxied: false }];
};

const isFor = (row: Row, { claim, type, name }: Wanted) =>
  row.domainId === claim.id &&
  row.integrationId === claim.dnsIntegrationId &&
  row.type === type &&
  row.name === name;

const load = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const claims = yield* selectClaims({});
  const rows = yield* sql`
    SELECT id, domain_id AS domainId, integration_id AS integrationId, zone_id AS zoneId,
      record_id AS recordId, type, name, created_at AS createdAt
    FROM dns_record ORDER BY id
  `.pipe(Rows.all(Row));
  const integrations = yield* sql`
    SELECT id, address AS zone, credential_secret_version_id AS credential, revision
    FROM integration WHERE kind = 'cloudflare' ORDER BY id
  `.pipe(Rows.all(Integration));
  return { claims, rows, integrations };
});

/** Commits that change what Alloco wants at Cloudflare and leave no other trace on its bus. */
const wakesOn = (event: Events.CommittedEvent) =>
  event.type === "resource.deleted" ||
  (event.type === "resource.changed" &&
    (event.data.kind === "port" || event.data.kind === "integration"));

const make = Effect.fn("DnsRecords.make")(function* (options: Options) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const cloudflare = yield* CloudflareDns;
  const bus = yield* EventBus;
  const installation = yield* installationId;
  const addresses = addressRecords((yield* NodeIdentity).addresses);
  const lock = yield* Lease.mutex(LockOrder.Locks.dnsRecords);
  const markerOf = (row: Ids.DnsRecordId) => `alloco ${installation} ${row}`;

  const commit = <A, E>(reason: string, body: Effect.Effect<A, E, Tx>) =>
    authorizer.runSystem(reason, "network.write", {}, () =>
      Effect.map(body, (result) => ({ result })),
    );

  /** Whether the record is the row's to change or delete. */
  const owns = (row: Row, { comment }: FoundRecord) =>
    comment === markerOf(row.id) || (row.recordId !== null && comment === `alloco ${row.id}`);

  /** The row's record: by the ID stored, or by the exact comment of a create nobody answered. */
  const recordOf = ({ records }: Zone, row: Row) =>
    records.find((record) =>
      row.recordId === null
        ? record.type === row.type &&
          record.name === row.name &&
          record.comment === markerOf(row.id)
        : record.id === row.recordId,
    );

  /** Stores the ID of a record before anything else happens to it. */
  const track = Effect.fn("DnsRecords.track")(function* (row: Ids.DnsRecordId, id: string) {
    const stored = yield* commit(
      "DNS record found at Cloudflare",
      WriteSql.use((sql) =>
        sql`UPDATE dns_record SET record_id = ${id} WHERE id = ${row} RETURNING id`.pipe(Rows.ids),
      ),
    );
    if (stored.length === 0) return yield* Outdated.make({});
  });

  const retire = Effect.fn("DnsRecords.retire")(function* (zone: Zone, row: Row) {
    const record = recordOf(zone, row);
    if (record === undefined && row.recordId === null) {
      const now = yield* Clock.currentTimeMillis;
      if (now - row.createdAt < LATE_CREATE_MS) return;
    }
    if (record !== undefined && owns(row, record)) {
      yield* track(row.id, record.id);
      yield* cloudflare
        .deleteRecord(zone.token, zone.id, record.id)
        .pipe(Effect.mapError(refusedBy));
      zone.records.splice(zone.records.indexOf(record), 1);
    }
    yield* commit(
      "DNS record gone at Cloudflare",
      WriteSql.use((sql) => sql`DELETE FROM dns_record WHERE id = ${row.id}`),
    );
  });

  const inputOf = (
    row: Ids.DnsRecordId,
    { type, name, content, proxied }: Wanted,
  ): RecordInput => ({ type, name, content, proxied, comment: markerOf(row) });

  /** Puts the row's record back in line with `wanted`, or says that it is gone. */
  const repair = Effect.fn("DnsRecords.repair")(function* (zone: Zone, row: Row, wanted: Wanted) {
    const record = recordOf(zone, row);
    if (record === undefined) return false;
    if (!owns(row, record)) {
      return yield* conflict(
        `The ownership comment on the ${row.type} record at ${row.name} changed. Restore "${markerOf(row.id)}" at Cloudflare, delete the record so alloco recreates it, or manage DNS manually.`,
      );
    }
    if (row.recordId === null) yield* track(row.id, record.id);
    const input = inputOf(row.id, wanted);
    const { name, content, proxied = false, comment } = record;
    if (!Equal.equals({ type: record.type, name, content, proxied, comment }, input)) {
      yield* cloudflare
        .updateRecord(zone.token, zone.id, record.id, input)
        .pipe(Effect.mapError(refusedBy));
    }
    return true;
  });

  /** Has a row ask for the record, unless its domain or integration moved since the pass read them. */
  const reserve = Effect.fn("DnsRecords.reserve")(function* (
    zone: Zone,
    { claim, type, name, content, proxied }: Wanted,
  ) {
    const id = yield* Ids.make("dnr");
    const now = yield* Clock.currentTimeMillis;
    const { integration } = zone;
    const [row] = yield* commit(
      "DNS record about to be created",
      WriteSql.use((sql) =>
        sql`
          INSERT INTO dns_record
            (id, domain_id, integration_id, zone_id, type, name, content, proxied, created_at)
          SELECT ${id}, d.id, i.id, ${zone.id}, ${type}, ${name}, ${content}, ${proxied ? 1 : 0},
            ${now}
          FROM domain_claim d JOIN integration i ON i.id = d.dns_integration_id
          WHERE d.id = ${claim.id} AND d.dns_provision = 1
            AND i.id = ${integration.id} AND i.revision = ${integration.revision}
          ON CONFLICT (domain_id, integration_id, type, name) DO UPDATE
            SET zone_id = excluded.zone_id, record_id = NULL, created_at = excluded.created_at
          RETURNING id
        `.pipe(Rows.all(Schema.Struct({ id: Ids.DnsRecordId }))),
      ),
    );
    return row === undefined ? yield* Outdated.make({}) : row.id;
  });

  const create = Effect.fn("DnsRecords.create")(function* (zone: Zone, record: Wanted) {
    const { name } = record;
    const clash = zone.records.find(
      ({ type, name: taken }) =>
        taken === name && (type === "CNAME" || (type === record.type && type !== "TXT")),
    );
    if (clash !== undefined) {
      const ours = clash.comment?.startsWith(`alloco ${installation} `) ?? false;
      return yield* conflict(
        ours
          ? `Another domain on this node already holds the ${clash.type} record at ${name}.`
          : `A ${clash.type} record at ${name} was not created by alloco, so alloco leaves it alone. Delete it at Cloudflare to let alloco manage the name, or keep its DNS manual.`,
      );
    }
    const row = yield* reserve(zone, record);
    const created = yield* cloudflare
      .createRecord(zone.token, zone.id, inputOf(row, record))
      .pipe(Effect.mapError(refusedBy));
    zone.records.push(created);
    yield* track(row, created.id);
  });

  /** Tells the domain how its records stand, unless its provisioning moved since the pass read it. */
  const report = Effect.fn("DnsRecords.report")(function* (
    claim: Claim,
    refusals: ReadonlyArray<RecordRefused | Outdated>,
  ) {
    if (refusals.some(({ _tag }) => _tag === "Outdated")) return;
    const refused = Arr.filter(refusals, isRefused);
    const { state, detail } =
      refused.find((refusal) => refusal.state === "conflict") ??
      refused[0] ??
      (addresses.length === 0
        ? failed(
            `This node has no public address set (ALLOCO_NODE_ADDRESSES), so alloco cannot point ${claim.hostname} at it.`,
          )
        : SYNCED);
    if (claim.dnsState === state && claim.dnsDetail === detail) return;
    yield* authorizer.runSystem(
      `DNS records ${state}`,
      "network.write",
      { scope: Access.unitScope(claim.unitId) },
      Effect.fn("DnsRecords.reportCommit")(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* sql`
          UPDATE domain_claim SET dns_state = ${state}, dns_detail = ${detail}
          WHERE id = ${claim.id} AND dns_provision = 1
            AND dns_integration_id = ${claim.dnsIntegrationId}
            AND dns_proxied = ${proxiedOf(claim) ? 1 : 0}
          RETURNING id
        `.pipe(Rows.ids);
        if (stored.length === 0) return { result: undefined };
        const after = yield* fetchClaim({ id: claim.id });
        return { result: undefined, events: [domainChanged(after, now)] };
      }),
    );
  });

  // Runs from loops that outlive the span this layer is built under: each pass starts its own trace.
  const pass = Effect.fn("DnsRecords.pass", { root: true })(function* () {
    const { claims, rows, integrations } = yield* readDb.read(load);
    const homes = onceEach<string>();
    const listings = onceEach<Array<FoundRecord>>();

    /** A zone the integration keeps records in: the one named, or else the one it is for. */
    const zoneFor = Effect.fn("DnsRecords.zoneFor")(function* (
      integrationId: Ids.IntegrationId | null,
      zoneId?: string,
    ) {
      const integration = integrations.find(({ id }) => id === integrationId);
      if (integration === undefined) return yield* failed("The DNS integration is gone.");
      if (integration.credential === null) {
        return yield* failed("The Cloudflare integration has no token.");
      }
      const token = yield* secrets
        .decryptVersion(integration.credential)
        .pipe(Effect.mapError(() => failed("The Cloudflare integration's token cannot be read.")));
      const home = homes(
        integration.id,
        cloudflare.readZone(token, integration.zone).pipe(Effect.map(({ id }) => id)),
      );
      const id = zoneId ?? (yield* home);
      const records = yield* listings(
        id,
        // A zone that is gone took its records along.
        Effect.catchIf(
          cloudflare.listRecords(token, id),
          ({ status }) => status === 404,
          () => Effect.succeed([]),
        ),
      );
      return { id, integration, token, records };
    });

    const provisioned = Arr.filter(
      claims,
      (claim) => claim.kind === "direct" || claim.provisionDns,
    );
    const wanted = Arr.flatMap(provisioned, (claim) => wantedBy(claim, addresses));
    for (const row of rows) {
      if (wanted.some((record) => isFor(row, record))) continue;
      yield* zoneFor(row.integrationId, row.zoneId).pipe(
        Effect.flatMap((zone) => retire(zone, row)),
        Effect.catchTags({
          Outdated: () => Effect.void,
          RecordRefused: ({ detail }) =>
            Effect.logWarning(`could not delete DNS record ${row.type} ${row.name}`, detail),
        }),
      );
    }

    const converge = Effect.fn("DnsRecords.converge")(function* (record: Wanted) {
      const { dnsIntegrationId } = record.claim;
      const row = rows.find((candidate) => isFor(candidate, record));
      if (row !== undefined) {
        const zone = yield* zoneFor(dnsIntegrationId, row.zoneId);
        if (yield* repair(zone, row, record)) return;
      }
      const zone = yield* zoneFor(dnsIntegrationId);
      yield* create(zone, record);
    });
    for (const claim of provisioned) {
      // A direct domain whose zone was never seen active waits, and its records stay as they are.
      if (claim.kind === "direct" && !claim.held) continue;
      const refusals: Array<RecordRefused | Outdated> = [];
      for (const record of wantedBy(claim, addresses)) {
        const note = (refusal: RecordRefused | Outdated) =>
          Effect.sync(() => void refusals.push(refusal));
        yield* converge(record).pipe(Effect.catchTags({ Outdated: note, RecordRefused: note }));
      }
      yield* report(claim, refusals);
    }
  });

  const reconcile = lock.use(
    Effect.catchCause(pass(), (cause) => Effect.logWarning("DNS record pass failed", cause)),
  );

  const { wake, settled } = yield* Wakes.make;
  yield* settled(WAKE_DELAY).pipe(Effect.andThen(reconcile), Loops.forever, Background.forkScoped);
  yield* Wakes.onSignals(
    bus,
    (signal) => signal._tag === "overflow" || (signal._tag === "event" && wakesOn(signal.event)),
    wake,
  );

  const every = options.dnsEvery === undefined ? Duration.minutes(10) : options.dnsEvery;
  yield* every === null
    ? wake
    : reconcile.pipe(Effect.andThen(Effect.sleep(every)), Loops.forever, Background.forkScoped);

  return {
    /** Queues a pass after a short quiet period; coalesces with one already queued. */
    wake,
    /** Runs a pass now, after any pass in flight. */
    reconcile,
  };
});

export class DnsRecords extends Context.Service<DnsRecords>()("alloco/domains/DnsRecords", {
  make,
}) {}

export const layer = (options: Options = {}) => Layer.effect(DnsRecords, make(options));
