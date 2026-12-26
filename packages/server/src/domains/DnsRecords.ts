/**
 * Keeps the DNS records alloco provisions at Cloudflare for domain claims with `dns_provision`:
 * `A`/`AAAA` records for both kinds, and the verification `TXT` record of an `http` claim.
 * One pass at a time creates missing records, repairs drift and deletes records nobody wants.
 * Only this database's own requests can authorize deletion. A restored copy can share the
 * installation marker with a newer database that has more claims.
 */
import * as NodeNet from "node:net";

import { Access, type Events, Gateway, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import {
  CloudflareDns,
  type FoundRecord,
  type LiveRecord,
  type RecordInput,
  type RecordType,
} from "./CloudflareDns.ts";
import type { CloudflareDnsError } from "./DomainErrors.ts";
import * as Hostnames from "./Hostnames.ts";
import { NodeIdentity } from "./NodeIdentity.ts";

interface Shape {
  /** Queues a pass after a short quiet period; coalesces with one already queued. */
  readonly wake: Effect.Effect<void>;
  /** Like `wake`, but the pass reads every tracked record at Cloudflare and retries refused ones. */
  readonly retry: Effect.Effect<void>;
  /** Runs one full pass now, after any pass in flight, reading every tracked record at Cloudflare. */
  readonly reconcile: Effect.Effect<void>;
}

export class DnsRecords extends Context.Service<DnsRecords, Shape>()("alloco/domains/DnsRecords") {}

export interface Options {
  /** Interval for full drift checks against Cloudflare; `null` disables periodic sweeps (reconciles only on commit). */
  readonly dnsEvery?: Duration.Duration | null;
}

/** Coalesces the commits that wake one pass. */
const WAKE_DELAY = Duration.seconds(1);
/** Backoff before a commit-woken pass retries an unchanged record Cloudflare refused. */
const RETRY_AFTER_MS = 60_000;
const KEEP_UNANSWERED_MS = Duration.toMillis(Duration.days(1));

const VERIFICATION_LABEL = "_alloco-verify";
const VERIFICATION_PREFIX = "alloco-verify=";

/** Verification TXT record name and value shared with `Domains` ownership checks. */
export const verificationOf = (hostname: string, token: string) => ({
  name: `${VERIFICATION_LABEL}.${Hostnames.withoutWildcard(hostname)}`,
  value: `${VERIFICATION_PREFIX}${token}`,
});

/**
 * Ownership comment written on every Cloudflare record alloco creates. The installation keeps
 * nodes sharing a zone apart, as their record IDs need not be.
 */
const markerOf = (installation: string, row: Ids.DnsRecordId) => `alloco ${installation} ${row}`;

const madeFor = (
  installation: string,
  found: ReadonlyArray<FoundRecord>,
  row: { readonly id: Ids.DnsRecordId; readonly type: string; readonly name: string },
) =>
  found.find(
    (candidate) =>
      candidate.type === row.type &&
      candidate.name === row.name &&
      candidate.comment === markerOf(installation, row.id),
  );

/** `verification_token` is `NULL` exactly on a `direct` claim, which has no TXT record. */
const OwnerRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  hostname: Schema.String,
  verification_token: Schema.NullOr(Schema.String),
  integration_id: Ids.IntegrationId,
  proxied: Schema.Literals([0, 1]),
  waiting: Schema.Literals([0, 1]),
  dns_state: Gateway.DnsState,
  dns_detail: Schema.NullOr(Schema.String),
});

const RecordTypeSchema = Schema.Literals(["A", "AAAA", "TXT"]);

const TrackedRow = Schema.Struct({
  id: Ids.DnsRecordId,
  domain_id: Ids.DomainClaimId,
  integration_id: Ids.IntegrationId,
  zone_id: Schema.String,
  record_id: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  type: RecordTypeSchema,
  name: Schema.String,
  content: Schema.String,
  proxied: Schema.Literals([0, 1]),
});
type TrackedRow = typeof TrackedRow.Type;

const IntegrationRow = Schema.Struct({
  id: Ids.IntegrationId,
  address: Schema.String,
  credential: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});
type IntegrationRow = typeof IntegrationRow.Type;

interface Wanted {
  readonly owner: Ids.DomainClaimId;
  readonly integration: Ids.IntegrationId;
  readonly type: RecordType;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
}

interface Owner {
  readonly id: Ids.DomainClaimId;
  readonly unit: Ids.UnitId;
  /** The settings its records were read with: its hostname and token never change. */
  readonly integration: Ids.IntegrationId;
  readonly proxied: boolean;
  /** A `direct` claim whose zone Cloudflare has not been seen to call active: its records wait. */
  readonly waiting: boolean;
  readonly state: Gateway.DnsState;
  readonly detail: string | null;
  readonly wanted: ReadonlyArray<Wanted>;
  /** Why some of its records cannot exist yet, reported as `failed` once the rest converge. */
  readonly blocked: string | null;
}

/** Why one record could not be brought in line this pass; its owner reports it. */
class RecordRefused extends Schema.TaggedError<RecordRefused>()("RecordRefused", {
  state: Schema.Literals(["conflict", "failed"]),
  detail: Schema.String,
}) {}

const isRefused = Schema.is(RecordRefused);

/** `skipped`: what the pass read changed before it could reserve a row; the next pass decides. */
type Outcome = RecordRefused | "synced" | "skipped";

const failed = (detail: string) => RecordRefused.make({ state: "failed", detail });

interface Addresses {
  readonly v4: string | undefined;
  readonly v6: string | undefined;
}

/** The node's first IPv4 and IPv6 address, IPv6 compressed the way Cloudflare writes it. */
const addressesOf = (addresses: ReadonlyArray<string>): Addresses => ({
  v4: addresses.find((address) => NodeNet.isIPv4(address)),
  v6: Arr.map(
    addresses.filter((address) => NodeNet.isIPv6(address)),
    (address) => new URL(`http://[${address}]`).hostname.slice(1, -1),
  )[0],
});

const addressRecords = (
  addresses: Addresses,
  base: Pick<Wanted, "owner" | "integration" | "name" | "proxied">,
): ReadonlyArray<Wanted> => [
  ...(addresses.v4 === undefined ? [] : [{ ...base, type: "A" as const, content: addresses.v4 }]),
  ...(addresses.v6 === undefined
    ? []
    : [{ ...base, type: "AAAA" as const, content: addresses.v6 }]),
];

const noAddress = (hostname: string) =>
  `This node has no public address set (ALLOCO_NODE_ADDRESSES), so alloco cannot point ${hostname} at it.`;

const ownerOf = (row: typeof OwnerRow.Type, addresses: Addresses): Owner => {
  const base = { owner: row.id, integration: row.integration_id };
  const proof =
    row.verification_token === null ? null : verificationOf(row.hostname, row.verification_token);
  return {
    id: row.id,
    unit: row.unit_id,
    integration: row.integration_id,
    proxied: row.proxied === 1,
    waiting: row.waiting === 1,
    state: row.dns_state,
    detail: row.dns_detail,
    wanted: [
      ...addressRecords(addresses, { ...base, name: row.hostname, proxied: row.proxied === 1 }),
      ...(proof === null
        ? []
        : [
            {
              ...base,
              type: "TXT" as const,
              name: proof.name,
              content: `"${proof.value}"`,
              proxied: false,
            },
          ]),
    ],
    blocked:
      addresses.v4 === undefined && addresses.v6 === undefined ? noAddress(row.hostname) : null,
  };
};

const keyOf = (record: {
  readonly owner: string;
  readonly integration: string;
  readonly type: string;
  readonly name: string;
}) => `${record.owner} ${record.integration} ${record.type} ${record.name}`;

const trackedKey = (row: TrackedRow) =>
  keyOf({ owner: row.domain_id, integration: row.integration_id, type: row.type, name: row.name });

const load = Effect.fn("DnsRecords.load")(function* (addresses: Addresses) {
  const sql = yield* ReadSql;
  const owners = yield* sql`
      SELECT d.id, p.unit_id, d.hostname, d.verification_token,
        d.dns_integration_id AS integration_id, d.dns_proxied AS proxied,
        (d.kind = 'direct' AND d.held_at IS NULL) AS waiting, d.dns_state, d.dns_detail
      FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE d.dns_provision = 1
      ORDER BY d.id
    `.pipe(Rows.all(OwnerRow));
  const tracked = yield* sql`
      SELECT id, domain_id, integration_id, zone_id, record_id, type, name, content, proxied, created_at
      FROM dns_record ORDER BY id
    `.pipe(Rows.all(TrackedRow));
  const integrations = yield* sql`
      SELECT id, address, credential_secret_version_id AS credential, revision FROM integration
      WHERE kind = 'cloudflare'
    `.pipe(Rows.all(IntegrationRow));
  return {
    owners: Arr.map(owners, (row) => ownerOf(row, addresses)),
    tracked,
    integrations: new Map(Arr.map(integrations, (row) => [row.id, row] as const)),
  };
});

const failureOf = (error: CloudflareDnsError) =>
  `Cloudflare ${error.status === undefined ? "could not be reached" : "refused"} (${error.operation}): ${error.detail}`;

const failedWith = (error: CloudflareDnsError) => failed(failureOf(error));

/**
 * A write refused as forbidden keeps Cloudflare's reason, and names DNS:Edit, the one permission
 * saving the token could not check.
 */
const writeFailedWith = (error: CloudflareDnsError) =>
  error.status === 403
    ? failed(`${failureOf(error)}. Check that the token has DNS:Edit on this zone.`)
    : failedWith(error);

const isGone = (error: CloudflareDnsError) => error.status === 404;

/** Whether the record Cloudflare holds is the one alloco wants. */
const holds = (live: LiveRecord, record: Wanted) =>
  live.type === record.type &&
  live.name === record.name &&
  live.proxied === record.proxied &&
  live.content === record.content;

/** Commits that change what alloco wants at Cloudflare and leave no other trace on its bus. */
const wakesOn = (event: Events.CommittedEvent) =>
  event.type === "resource.deleted" ||
  (event.type === "resource.changed" &&
    (event.data.kind === "port" || event.data.kind === "integration"));

const make = Effect.fn("DnsRecords.make")(function* (options: Options) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const cloudflare = yield* CloudflareDns;
  const identity = yield* NodeIdentity;
  const bus = yield* EventBus;
  const installation = yield* installationId;
  const addresses = addressesOf(identity.addresses);
  const lock = yield* Lease.mutex(LockOrder.Locks.dnsRecords);
  /** Recent refusals by record key, with the wanted state they were refused for. */
  const refusals = new Map<
    string,
    { readonly at: number; readonly wanted: string; readonly refused: RecordRefused }
  >();

  /** Runs `attempt`, unless a woken pass would repeat a refusal less than a minute old. */
  const paced = <A, E, R>(
    verify: boolean,
    key: string,
    wanted: string,
    attempt: Effect.Effect<A | RecordRefused, E, R>,
  ): Effect.Effect<A | RecordRefused, E, R> =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const recent = refusals.get(key);
      if (
        !verify &&
        recent !== undefined &&
        recent.wanted === wanted &&
        now - recent.at < RETRY_AFTER_MS
      ) {
        return Effect.succeed(recent.refused);
      }
      return Effect.tap(attempt, (outcome) =>
        Effect.sync(() => {
          if (isRefused(outcome)) refusals.set(key, { at: now, wanted, refused: outcome });
          else refusals.delete(key);
        }),
      );
    });

  const commit = <A, E>(reason: string, body: Effect.Effect<A, E, Tx>) =>
    authorizer.runSystem(reason, "network.write", {}, () =>
      Effect.map(body, (result) => ({ result })),
    );

  /** Reserves a row for `wanted`, unless its owner or integration moved since the pass read them. */
  const insertRow = Effect.fn("DnsRecords.insertRow")(function* (
    wanted: Wanted,
    zoneId: string,
    revision: number,
  ) {
    const id = yield* Ids.make("dnr");
    const now = yield* Clock.currentTimeMillis;
    const reserved = yield* commit(
      "DNS record about to be created",
      WriteSql.use((sql) =>
        sql`
          INSERT INTO dns_record
            (id, domain_id, integration_id, zone_id, type, name, content, proxied, created_at)
          SELECT ${id}, ${wanted.owner}, ${wanted.integration}, ${zoneId}, ${wanted.type},
            ${wanted.name}, ${wanted.content}, ${wanted.proxied ? 1 : 0}, ${now}
          WHERE EXISTS (
              SELECT 1 FROM integration WHERE id = ${wanted.integration} AND revision = ${revision}
            )
            AND EXISTS (
              SELECT 1 FROM domain_claim
              WHERE id = ${wanted.owner} AND dns_provision = 1
                AND dns_integration_id = ${wanted.integration}
            )
          RETURNING id
        `.pipe(Rows.ids),
      ),
    );
    return reserved.length === 0 ? null : id;
  });

  const storeRecord = (row: Ids.DnsRecordId, recordId: string, wanted: Wanted) =>
    commit(
      "DNS record written at Cloudflare",
      WriteSql.use(
        (sql) => sql`
          UPDATE dns_record
          SET record_id = ${recordId}, content = ${wanted.content},
            proxied = ${wanted.proxied ? 1 : 0}
          WHERE id = ${row}
        `,
      ),
    );

  /** Stores the id of a record a create made though its answer was lost, before anything else. */
  const adopt = (row: Ids.DnsRecordId, recordId: string) =>
    commit(
      "DNS record found at Cloudflare",
      WriteSql.use((sql) =>
        sql`UPDATE dns_record SET record_id = ${recordId} WHERE id = ${row} RETURNING id`.pipe(
          Effect.map((rows) => rows.length === 1),
        ),
      ),
    );

  const forgetRow = (row: Ids.DnsRecordId) =>
    commit(
      "DNS record gone at Cloudflare",
      WriteSql.use((sql) => sql`DELETE FROM dns_record WHERE id = ${row}`),
    );

  /** One pass's view of each integration: its token and zone, looked up at most once. */
  const sessions = () => {
    const tokens = new Map<Ids.IntegrationId, Redacted.Redacted<string>>();
    const zones = new Map<Ids.IntegrationId, string>();
    return {
      token: Effect.fn("DnsRecords.token")(function* (integration: IntegrationRow) {
        const known = tokens.get(integration.id);
        if (known !== undefined) return known;
        if (integration.credential === null) {
          return yield* failed("The Cloudflare integration has no token.");
        }
        const token = yield* secrets
          .decryptVersion(integration.credential)
          .pipe(
            Effect.mapError(() => failed("The Cloudflare integration's token cannot be read.")),
          );
        tokens.set(integration.id, token);
        return token;
      }),
      remember: (integration: Ids.IntegrationId, zoneId: string) =>
        void zones.set(integration, zoneId),
      zone: (integration: Ids.IntegrationId) => zones.get(integration),
    };
  };

  // Runs from loops that outlive the span this layer is built under: each pass starts its own trace.
  const pass = Effect.fn("DnsRecords.pass", { root: true })(function* (verify: boolean) {
    const snapshot = yield* readDb.read(load(addresses));
    const session = sessions();
    const tracked = new Map(Arr.map(snapshot.tracked, (row) => [trackedKey(row), row] as const));
    const ours = new Set(
      Arr.flatMap(snapshot.tracked, (row) => (row.record_id === null ? [] : [row.record_id])),
    );
    const settling = Arr.filter(snapshot.owners, (owner) => !owner.waiting);
    const wanted = Arr.flatMap(settling, (owner) => owner.wanted);
    const wantedKeys = new Set(
      Arr.map(
        Arr.flatMap(snapshot.owners, (owner) => owner.wanted),
        keyOf,
      ),
    );

    const integrationOf = (id: Ids.IntegrationId) => {
      const found = snapshot.integrations.get(id);
      return found === undefined
        ? Effect.fail(failed("The DNS integration is gone."))
        : Effect.succeed(found);
    };

    const tokenFor = (id: Ids.IntegrationId) =>
      Effect.flatMap(integrationOf(id), (integration) => session.token(integration));

    const zoneFor = Effect.fn("DnsRecords.zoneFor")(function* (id: Ids.IntegrationId) {
      const known = session.zone(id);
      if (known !== undefined) return known;
      const integration = yield* integrationOf(id);
      const token = yield* session.token(integration);
      const zoneId = yield* cloudflare
        .findZone(token, integration.address)
        .pipe(Effect.mapError(failedWith));
      session.remember(id, zoneId);
      return zoneId;
    });

    const list = (token: Redacted.Redacted<string>, zoneId: string, name: string) =>
      cloudflare.listRecords(token, zoneId, name).pipe(Effect.mapError(failedWith));

    const clashIn = (
      found: ReadonlyArray<FoundRecord>,
      record: Wanted,
    ): RecordRefused | undefined => {
      const clash = found.find(
        (candidate) =>
          (candidate.type === record.type && record.type !== "TXT") || candidate.type === "CNAME",
      );
      if (clash === undefined) return undefined;
      return RecordRefused.make({
        state: "conflict",
        detail: ours.has(clash.id)
          ? `Another domain on this node already holds the ${clash.type} record at ${record.name}.`
          : `A ${clash.type} record at ${record.name} was not created by alloco, so alloco leaves it alone. Delete it at Cloudflare to let alloco manage the name, or keep its DNS manual.`,
      });
    };

    const inputOf = (row: Ids.DnsRecordId, record: Wanted): RecordInput => ({
      type: record.type,
      name: record.name,
      content: record.content,
      proxied: record.proxied,
      comment: markerOf(installation, row),
    });

    const create = Effect.fn("DnsRecords.create")(function* (
      token: Redacted.Redacted<string>,
      row: Ids.DnsRecordId,
      zoneId: string,
      record: Wanted,
    ) {
      const created = yield* cloudflare
        .createRecord(token, zoneId, inputOf(row, record))
        .pipe(Effect.mapError(writeFailedWith));
      yield* storeRecord(row, created, record);
      return "synced" as const;
    });

    const owned = (row: TrackedRow, live: LiveRecord) =>
      live.comment === markerOf(installation, row.id) ||
      (row.record_id !== null && live.comment === `alloco ${row.id}`);

    const read = (token: Redacted.Redacted<string>, zone: string, id: string) =>
      cloudflare.readRecord(token, zone, id).pipe(
        Effect.catchIf(isGone, () => Effect.succeed(null)),
        Effect.mapError(failedWith),
      );

    /** A record alloco holds by id: put it back in line with `record` when it drifted. */
    const keep = Effect.fn("DnsRecords.keep")(function* (
      token: Redacted.Redacted<string>,
      row: TrackedRow,
      recordId: string,
      record: Wanted,
    ) {
      const stored = row.content === record.content && (row.proxied === 1) === record.proxied;
      if (!verify && stored) {
        const held = refusals.get(keyOf(record))?.refused;
        if (held?.state === "conflict") return yield* held;
        return "synced" as const;
      }
      const live = yield* read(token, row.zone_id, recordId);
      if (live !== null && !owned(row, live))
        return yield* RecordRefused.make({
          state: "conflict",
          detail: `The ownership comment on the ${row.type} record at ${row.name} changed. Restore "${markerOf(installation, row.id)}" at Cloudflare, delete the record so alloco recreates it, or manage DNS manually.`,
        });
      if (live?.comment === markerOf(installation, row.id) && holds(live, record)) {
        if (!stored) yield* storeRecord(row.id, recordId, record);
        return "synced" as const;
      }
      const updated =
        live === null
          ? false
          : yield* cloudflare
              .updateRecord(token, row.zone_id, recordId, inputOf(row.id, record))
              .pipe(
                Effect.as(true),
                Effect.catchIf(isGone, () => Effect.succeed(false)),
                Effect.mapError(writeFailedWith),
              );
      if (updated) {
        yield* storeRecord(row.id, recordId, record);
        return "synced" as const;
      }
      yield* forgetRow(row.id);
      ours.delete(recordId);
      return yield* fresh(token, record);
    });

    /** A tracked row Cloudflare never confirmed: adopt the record its comment names, or create it. */
    const resume = Effect.fn("DnsRecords.resume")(function* (
      token: Redacted.Redacted<string>,
      row: TrackedRow,
      record: Wanted,
    ) {
      const found = yield* list(token, row.zone_id, row.name);
      const mine = madeFor(installation, found, row);
      if (mine !== undefined) {
        if (!(yield* adopt(row.id, mine.id))) return "skipped" as const;
        ours.add(mine.id);
        return yield* keep(token, row, mine.id, record);
      }
      const clash = clashIn(found, record);
      if (clash !== undefined) return yield* clash;
      return yield* create(token, row.id, row.zone_id, record);
    });

    const fresh = Effect.fn("DnsRecords.fresh")(function* (
      token: Redacted.Redacted<string>,
      record: Wanted,
    ) {
      const zoneId = yield* zoneFor(record.integration);
      const found = yield* list(token, zoneId, record.name);
      const clash = clashIn(found, record);
      if (clash !== undefined) return yield* clash;
      const { revision } = yield* integrationOf(record.integration);
      const row = yield* insertRow(record, zoneId, revision);
      if (row === null) return "skipped" as const;
      return yield* create(token, row, zoneId, record);
    });

    const converge = Effect.fn("DnsRecords.converge")(function* (record: Wanted) {
      const token = yield* tokenFor(record.integration);
      const row = tracked.get(keyOf(record));
      if (row === undefined) return yield* fresh(token, record);
      if (row.record_id === null) return yield* resume(token, row, record);
      return yield* keep(token, row, row.record_id, record);
    });

    const retire = Effect.fn("DnsRecords.retire")(function* (row: TrackedRow) {
      if (row.record_id === null && !verify && !wanted.some((record) => record.name === row.name))
        return;
      const token = yield* tokenFor(row.integration_id);
      let recordId = row.record_id;
      if (recordId === null) {
        const found = yield* list(token, row.zone_id, row.name);
        const mine = madeFor(installation, found, row);
        if (mine === undefined) {
          const now = yield* Clock.currentTimeMillis;
          if (now - row.created_at >= KEEP_UNANSWERED_MS) yield* forgetRow(row.id);
          return;
        }
        recordId = mine.id;
        if (!(yield* adopt(row.id, recordId))) return;
      }
      const live = yield* read(token, row.zone_id, recordId);
      if (live !== null && owned(row, live)) {
        yield* cloudflare.deleteRecord(token, row.zone_id, recordId).pipe(
          Effect.catchIf(isGone, () => Effect.void),
          Effect.mapError(writeFailedWith),
        );
      }
      yield* forgetRow(row.id);
    });

    const attempted = new Set<string>();
    for (const row of snapshot.tracked) {
      if (wantedKeys.has(trackedKey(row))) continue;
      attempted.add(`retire ${row.id}`);
      yield* paced(
        verify,
        `retire ${row.id}`,
        "",
        retire(row).pipe(
          Effect.catchTags({
            RecordRefused: (refused) =>
              Effect.as(
                Effect.logWarning(
                  `could not delete DNS record ${row.type} ${row.name}`,
                  refused.detail,
                ),
                refused,
              ),
          }),
        ),
      );
    }

    const outcomes = new Map<Ids.DomainClaimId, Array<Outcome>>();
    for (const record of wanted) {
      const key = keyOf(record);
      attempted.add(key);
      const revision = snapshot.integrations.get(record.integration)?.revision;
      const want = `${record.content} ${record.proxied} ${revision}`;
      const outcome: Outcome = yield* paced(
        verify,
        key,
        want,
        converge(record).pipe(
          Effect.catchTags({ RecordRefused: (refused) => Effect.succeed(refused) }),
        ),
      );
      outcomes.set(record.owner, [...(outcomes.get(record.owner) ?? []), outcome]);
    }
    for (const key of refusals.keys()) {
      if (!attempted.has(key)) refusals.delete(key);
    }

    for (const owner of settling) {
      const settled = settle(owner, outcomes.get(owner.id) ?? []);
      if (settled === undefined) continue;
      if (settled.state === owner.state && settled.detail === owner.detail) continue;
      yield* recordState(owner, settled);
    }
  });

  /** Drops `settled` when the domain's provisioning moved since the pass read it: its change woke the next. */
  const recordState = Effect.fn("DnsRecords.recordState")(function* (
    owner: Owner,
    settled: Gateway.DnsProvisioning,
  ) {
    yield* authorizer.runSystem(
      `DNS records ${settled.state}`,
      "network.write",
      { scope: Access.unitScope(owner.unit) },
      Effect.fn("DnsRecords.recordStateCommit")(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* sql`
          UPDATE domain_claim SET dns_state = ${settled.state}, dns_detail = ${settled.detail}
          WHERE id = ${owner.id} AND dns_provision = 1
            AND dns_integration_id = ${owner.integration} AND dns_proxied = ${owner.proxied ? 1 : 0}
          RETURNING kind, hostname, acme_state, route_revision
        `.pipe(Rows.all(DomainEventRow));
        return {
          result: undefined,
          events: Arr.map(moved, (row) => domainChanged(owner, row, now)),
        };
      }),
    );
  });

  const guarded = (verify: boolean) =>
    lock.use(
      pass(verify).pipe(
        Effect.catchCause((cause) => Effect.logWarning("DNS record pass failed", cause)),
      ),
    );

  const wakes = yield* Queue.sliding<void>(1);
  const verifyNext = yield* Ref.make(false);
  const wake = Effect.asVoid(Queue.offer(wakes, undefined));
  const retry = Effect.andThen(Ref.set(verifyNext, true), wake);

  yield* Queue.take(wakes).pipe(
    Effect.andThen(Effect.sleep(WAKE_DELAY)),
    Effect.andThen(Queue.clear(wakes)),
    Effect.andThen(Ref.getAndSet(verifyNext, false)),
    Effect.flatMap(guarded),
    Loops.forever,
    Background.forkScoped,
  );

  // An overflowing subscription ends; waking covers what it dropped, and the loop subscribes again.
  const listen = Effect.scoped(
    Effect.flatMap(bus.subscribe({}), (signals) =>
      Queue.take(signals).pipe(
        Effect.flatMap((signal) =>
          signal._tag === "overflow" || (signal._tag === "event" && wakesOn(signal.event))
            ? wake
            : Effect.void,
        ),
        Loops.forever,
      ),
    ),
  ).pipe(Effect.ignoreCause, Effect.withSpan("DnsRecords.listen", { root: true }));
  yield* listen.pipe(Loops.forever, Background.forkScoped);

  const every = options.dnsEvery === undefined ? Duration.minutes(10) : options.dnsEvery;
  if (every !== null) {
    yield* guarded(true).pipe(
      Effect.andThen(Effect.sleep(every)),
      Loops.forever,
      Background.forkScoped,
    );
  } else {
    yield* wake;
  }

  return DnsRecords.of({ wake, retry, reconcile: guarded(true) });
});

const DomainEventRow = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("http"),
    hostname: Schema.String,
    acme_state: Schema.Literals(["waiting_for_dns", "active"]),
    route_revision: Schema.Int,
  }),
  Schema.Struct({ kind: Schema.Literal("direct") }),
]);

const domainChanged = (
  owner: Owner,
  row: typeof DomainEventRow.Type,
  now: number,
): Events.EventDraft =>
  row.kind === "direct"
    ? resourceChanged({
        scope: Access.unitScope(owner.unit),
        resourceId: owner.id,
        revision: null,
        kind: "domain",
        now,
      })
    : {
        type: "domain.changed",
        at: DateTime.makeUnsafe(now),
        scope: Access.unitScope(owner.unit),
        resourceId: owner.id,
        revision: row.route_revision,
        data: { hostname: row.hostname, state: row.acme_state },
      };

const settle = (
  owner: Owner,
  outcomes: ReadonlyArray<Outcome>,
): Gateway.DnsProvisioning | undefined => {
  if (outcomes.includes("skipped")) return undefined;
  const refusals = Arr.filter(
    outcomes,
    (outcome): outcome is RecordRefused => typeof outcome !== "string",
  );
  const refused =
    refusals.find((outcome) => outcome.state === "conflict") ??
    refusals.find((outcome) => outcome.state === "failed");
  if (refused !== undefined) return { state: refused.state, detail: refused.detail };
  if (owner.blocked !== null) return { state: "failed", detail: owner.blocked };
  return { state: "synced", detail: null };
};

export const layer = (options: Options = {}) => Layer.effect(DnsRecords, make(options));
