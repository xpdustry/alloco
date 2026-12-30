import { Access, Gateway, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import { bareOrigin } from "@alloco/core/http/BareOrigin.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlError } from "effect/sql";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Writes from "#access/Writes.ts";
import { CloudflareDns } from "#domains/CloudflareDns.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import * as Hostnames from "#domains/Hostnames.ts";
import { RouteSignal } from "#domains/RouteSignal.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as DiscordUrls from "./DiscordUrls.ts";
import * as GitUrls from "./GitUrls.ts";
import { canonicalRegistry } from "./Registries.ts";

const MAX_CREDENTIAL = 1024;
const MAX_ACCESS_KEY_ID = 128;
const MAX_USERNAME = 256;

type Secret = Redacted.Redacted<string>;
type IntegrationCreate = Omit<Gateway.IntegrationCreate, "credential"> & {
  readonly credential: Secret;
};
type IntegrationUpdate = Omit<Gateway.IntegrationUpdate, "credential"> & {
  readonly credential?: Secret;
};

/** The Discord IDs an integration pings, as its row holds them. */
export const StoredPings = Schema.fromJsonString(Gateway.DiscordPings);
const encodePings = Schema.encodeEffect(StoredPings);

const Millis = Schema.DateTimeUtcFromMillis;
const IntegrationRow = Schema.Struct({
  ...Gateway.Integration.fields,
  hasCredential: Schema.BooleanFromBit,
  createdAt: Millis,
  updatedAt: Millis,
  startsAndStops: Schema.BooleanFromBit,
  deploys: Schema.BooleanFromBit,
  pingUsers: StoredPings,
  pingRoles: StoredPings,
  deliveredAt: Schema.NullOr(Millis),
  deliveryError: Schema.NullOr(Schema.String),
  stopped: Schema.BooleanFromBit,
  discord: Schema.Null,
});

const integrationOf = ({
  deliveredAt,
  deliveryError,
  deploys,
  pingRoles,
  pingUsers,
  startsAndStops,
  stopped,
  ...integration
}: typeof IntegrationRow.Type): Gateway.Integration => {
  if (integration.kind !== "discord") return integration;
  const lastDelivery =
    deliveredAt === null
      ? null
      : { at: deliveredAt, ok: deliveryError === null, detail: deliveryError };
  return {
    ...integration,
    discord: { startsAndStops, deploys, pingUsers, pingRoles, lastDelivery, stopped },
  };
};

const selectIntegrations = (orgs: ReadonlyArray<Ids.OrgId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, organisation_id AS organisationId, name, kind, address,
        access_key_id AS accessKeyId, username,
        credential_secret_version_id IS NOT NULL AS hasCredential, NULL AS discord,
        discord_runs AS startsAndStops, discord_deploys AS deploys,
        discord_ping_users AS pingUsers, discord_ping_roles AS pingRoles,
        delivered_at AS deliveredAt, delivery_error AS deliveryError, delivery_stopped AS stopped,
        revision, created_at AS createdAt, updated_at AS updatedAt
      FROM integration WHERE ${sql.in("organisation_id", orgs)} ORDER BY name
    `.pipe(Rows.all(IntegrationRow), Effect.map(Arr.map(integrationOf))),
  );

export const fetchIntegration = (org: Ids.OrgId, id: Ids.IntegrationId) =>
  Effect.flatMap(selectIntegrations([org]), (integrations) => {
    const found = integrations.find((integration) => integration.id === id);
    return found === undefined ? NotFound.make({ resource: id }) : Effect.succeed(found);
  });

const invalid = (detail: string) => Invalid.make({ code: "invalid_integration", detail });
const inUse = (detail: string) => Conflict.make({ code: "integration_in_use", detail });

const checkZone = (address: string) => {
  const checked = Hostnames.check(address);
  if ("problem" in checked) return invalid(`Zone: ${checked.problem}`);
  return checked.wildcard
    ? invalid("The zone cannot be a wildcard.")
    : Effect.succeed(checked.hostname);
};

/** Each kind's address as alloco keeps it. */
const ADDRESSES = {
  cloudflare: checkZone,
  git: (address) => {
    const checked = GitUrls.canonical(address);
    return "problem" in checked
      ? invalid(`Address: ${checked.problem}`)
      : Effect.succeed(checked.url);
  },
  s3: (address) => {
    const origin = bareOrigin(address);
    return origin === undefined
      ? invalid(
          "Use an HTTP or HTTPS address such as https://s3.example.com:9000. Omit paths, credentials, queries and fragments.",
        )
      : Effect.succeed(origin);
  },
  registry: (address) => {
    const host = address.trim().replace(/^https:\/\/|\/+$/gu, "");
    return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/iu.test(host)
      ? Effect.succeed(canonicalRegistry(host))
      : invalid(
          "Use the registry's host as image names spell it, such as ghcr.io, registry.example.com:5000 or docker.io. Omit paths and credentials.",
        );
  },
} as const satisfies Readonly<
  Record<
    Exclude<Gateway.IntegrationKind, "discord">,
    (address: string) => Effect.Effect<string, Invalid>
  >
>;

const checkText = (label: string, value: string, max: number) =>
  value === "" || value.length > max || /\s/u.test(value)
    ? invalid(`The ${label} must be 1–${max} characters with no spaces.`)
    : Effect.succeed(value);

/** `value` when `kind` takes a `label`, which it then needs; otherwise it may not be given. */
const checkAccount = (
  kind: Gateway.IntegrationKind,
  takenBy: "s3" | "registry",
  label: string,
  value: string | null,
  max: number,
) => {
  if (kind === takenBy) return checkText(label, value?.trim() ?? "", max);
  return value === null
    ? Effect.succeed(null)
    : invalid(`Only ${takenBy} integrations accept the ${label}.`);
};

const checkCredential = (credential: Secret) =>
  Effect.as(checkText("credential", Redacted.value(credential), MAX_CREDENTIAL), credential);

/**
 * The address and credential to keep. A `discord` one's URL is a secret as a whole: the webhook and
 * thread it names, without the token, stand for its address.
 */
const checkTarget = Effect.fn("Integrations.checkTarget")(function* (
  kind: Gateway.IntegrationKind,
  { address, credential }: Pick<IntegrationUpdate, "address" | "credential">,
  current: Gateway.Integration | undefined,
) {
  const checked = credential === undefined ? undefined : yield* checkCredential(credential);
  if (kind !== "discord") {
    const kept = address === undefined ? current?.address : yield* ADDRESSES[kind](address);
    if (kept === undefined) return yield* invalid("Give the address.");
    return { address: kept, credential: checked };
  }
  if (address !== undefined) {
    // Said without repeating it: a URL pasted here is its token in a field shown to all.
    return yield* invalid("A Discord webhook takes no address: give its URL as the credential.");
  }
  if (checked === undefined) return { address: current?.address ?? "", credential: checked };
  const hook = DiscordUrls.parse(Redacted.value(checked));
  if ("problem" in hook) return yield* invalid(hook.problem);
  return {
    address: hook.threadId === null ? hook.id : `${hook.id}?thread_id=${hook.threadId}`,
    credential: Redacted.make(DiscordUrls.canonical(hook)),
  };
});

const NOTHING_SENT = { startsAndStops: false, deploys: false, pingUsers: [], pingRoles: [] };

/** Everything a row holds but its secret, from what was asked over what was there. */
const settle = Effect.fn("Integrations.settle")(function* (
  kind: Gateway.IntegrationKind,
  input: IntegrationCreate | IntegrationUpdate,
  current?: Gateway.Integration,
) {
  if (input.discord !== undefined && kind !== "discord") {
    return yield* invalid("Only Discord integrations choose what they send.");
  }
  const { address, credential } = yield* checkTarget(kind, input, current);
  const { deploys, pingRoles, pingUsers, startsAndStops } = {
    ...NOTHING_SENT,
    ...current?.discord,
    ...input.discord,
  };
  return {
    name: input.name ?? current?.name ?? "",
    address,
    credential,
    accessKeyId: yield* checkAccount(
      kind,
      "s3",
      "access key ID",
      input.accessKeyId ?? current?.accessKeyId ?? null,
      MAX_ACCESS_KEY_ID,
    ),
    username: yield* checkAccount(
      kind,
      "registry",
      "username",
      input.username ?? current?.username ?? null,
      MAX_USERNAME,
    ),
    startsAndStops,
    deploys,
    pingUsers: yield* Effect.orDie(encodePings(Arr.dedupe(pingUsers))),
    pingRoles: yield* Effect.orDie(encodePings(Arr.dedupe(pingRoles))),
  };
});

/** One integration has each name, and one signs in to each registry, so a pull never has to choose. */
const orTaken =
  ({ address, name }: { readonly name: string; readonly address: string }) =>
  <A, E, R>(write: Effect.Effect<A, E, R>) =>
    Effect.catchIf(
      write,
      (error) =>
        SqlError.isSqlError(error) &&
        error.reason._tag === "UniqueViolation" &&
        error.reason.constraint.includes("address"),
      () =>
        Conflict.make({
          code: "registry_taken",
          detail: `Another registry integration already signs in to ${address}.`,
        }),
    ).pipe(Writes.orTaken(`${name} is already in use.`, "name_taken"));

/** Starts, stops and deploys are sent from now on: none from before. */
const historyTop = ReadSql.use((sql) =>
  Rows.count(sql`SELECT coalesce(max(seq), 0) AS count FROM history_entry`),
);

const uses = (count: number, one: string, many: string, rest: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many} ${rest}`];

const BackupUses = Schema.Struct({
  policies: Schema.Int,
  pending: Schema.Int,
  backups: Schema.Int,
});

const backupUsesOf = Effect.fn("Integrations.backupUsesOf")(function* (id: Ids.IntegrationId) {
  const sql = yield* ReadSql;
  // The step's tag and input path are pinned in `Backups.test.ts`.
  const { backups, pending, policies } = yield* sql`
    SELECT
      (SELECT count(*) FROM backup_policy WHERE destination_integration_id = ${id}) AS policies,
      (SELECT count(*) FROM operation_step s
        JOIN operation o ON o.id = s.operation_id AND o.finished_at IS NULL
        WHERE s.tag = 'lifecycle.backup.store' AND s.state NOT IN ('done', 'skipped')
          AND s.checkpoint_json ->> '$.input.destination.integrationId' = ${id}
          AND NOT EXISTS (
            SELECT 1 FROM backup b WHERE b.id = s.checkpoint_json ->> '$.input.backupId'
          )) AS pending,
      (SELECT count(*) FROM backup WHERE destination_integration_id = ${id}) AS backups
  `.pipe(Rows.one(BackupUses));
  return [
    ...uses(policies, "backup policy sends", "backup policies send", "to it"),
    ...uses(pending, "backup is", "backups are", "still being made for it"),
    ...uses(backups, "backup is", "backups are", "kept in it"),
  ];
});

/** Forgets the DNS records Cloudflare never confirmed that no domain asks for any more. */
const dropUnanswered = (id: Ids.IntegrationId) =>
  WriteSql.use(
    (sql) => sql`
      DELETE FROM dns_record WHERE integration_id = ${id} AND record_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM domain_claim d
          WHERE d.id = dns_record.domain_id AND d.dns_integration_id = ${id} AND d.dns_provision = 1
        )
    `,
  );

/** The panel hostname when its certificate issues through `id`, else `null`. */
const panelUsing = (id: Ids.IntegrationId) =>
  Effect.map(GatewaySettings.read, ({ settings }) =>
    settings.panelDnsIntegrationId === id ? settings.panelHostname : null,
  );

const ClaimRow = Schema.Struct({ hostname: Schema.String, isHttp: Schema.BooleanFromBit });

const claimsOf = (id: Ids.IntegrationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT hostname, kind = 'http' AS isHttp FROM domain_claim
      WHERE dns_integration_id = ${id} ORDER BY hostname
    `.pipe(Rows.all(ClaimRow)),
  );

/** Refuses to point `current` elsewhere while something kept there would be lost sight of. */
const checkMove = Effect.fn("Integrations.checkMove")(function* (
  { id, kind }: Gateway.Integration,
  address: string,
) {
  const sql = yield* ReadSql;
  if (kind === "s3") {
    const backups = yield* backupUsesOf(id);
    if (backups.length === 0) return;
    return yield* inUse(
      `The endpoint cannot change while backups use it: ${backups.join(", ")}. Rotate its credentials instead, or add an integration for the new endpoint.`,
    );
  }
  if (kind !== "cloudflare") return;
  yield* dropUnanswered(id);
  const records = yield* Rows.count(
    sql`SELECT count(*) AS count FROM dns_record WHERE integration_id = ${id}`,
  );
  if (records > 0) {
    return yield* inUse(
      `The zone cannot change while alloco keeps ${records} DNS ${records === 1 ? "record" : "records"} in it. Turn off DNS provisioning on its domains, and release or move its TCP and UDP ports' domains, first.`,
    );
  }
  const claims = yield* claimsOf(id);
  const panel = yield* panelUsing(id);
  const outside = [
    ...claims.map(({ hostname }) => hostname),
    ...(panel === null ? [] : [panel]),
  ].find((hostname) => !Hostnames.covers(address, hostname));
  if (outside !== undefined) {
    return yield* invalid(`${outside} uses this integration and lies outside ${address}.`);
  }
});

const VersionRow = Schema.Struct({ version: Schema.NullOr(Ids.SecretVersionId) });

const changed = ({ id, organisationId, revision }: Gateway.Integration) =>
  Writes.changed("integration", Access.orgScope(organisationId), id, revision);

export const Integrations = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const routeSignal = yield* RouteSignal;
  const readDb = yield* ReadDb;
  const cloudflare = yield* CloudflareDns;

  /**
   * Asks Cloudflare whether the token a save leaves in place reads its zone, when the save changes
   * either. Only reads are checked: no write-free way to ask for DNS:Edit is documented.
   */
  const zoneSeen = Effect.fn("Integrations.zoneSeen")(function* (
    kind: Gateway.IntegrationKind,
    input: IntegrationCreate | IntegrationUpdate,
    current?: Gateway.Integration,
  ) {
    if (kind !== "cloudflare") return undefined;
    const { address: zone, credential } = yield* checkTarget(kind, input, current);
    if (zone === current?.address && credential === undefined) return undefined;
    const token = credential ?? (current === undefined ? undefined : yield* storedToken(current));
    if (token === undefined) return undefined;
    const at = yield* Clock.currentTimeMillis;
    const status = yield* Effect.flatMap(cloudflare.readZone(token, zone), (found) =>
      Effect.as(cloudflare.listRecords(token, found.id), found.status),
    ).pipe(
      Effect.catchTags({
        CloudflareDnsError: (error) =>
          invalid(
            error.status !== undefined && error.status < 500
              ? `Cloudflare refused the token for ${zone}: ${error.detail}. Saving checks that the token can read ${zone} and its DNS records. Publishing them also needs DNS:Edit.`
              : `Cloudflare could not be asked about the token for ${zone} (${error.detail}). Try again.`,
          ),
      }),
    );
    return { status, at };
  });

  const storedToken = Effect.fn("Integrations.storedToken")(function* ({
    id,
  }: Gateway.Integration) {
    const { version } = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT credential_secret_version_id AS version FROM integration WHERE id = ${id}
        `.pipe(Rows.oneOr(VersionRow, () => NotFound.make({ resource: id }))),
      ),
    );
    return version === null ? undefined : yield* Effect.orDie(secrets.decryptVersion(version));
  });

  const seal = (org: Ids.OrgId, id: Ids.IntegrationId, credential: Secret) =>
    secrets.createVersion({
      scope: `org:${org}`,
      keyName: `integration:${id}`,
      plaintext: credential,
    });

  /**
   * A Discord webhook shows its whole channel the problems of every server and project of the
   * organisation: only someone who may read them all points one somewhere or says what it sends.
   */
  const readsAll = (principal: Principal, org: Ids.OrgId) =>
    authorizer.authorize(principal, "config.read", { scope: Access.orgScope(org) });

  const list = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.orgScope(org) }),
        selectIntegrations([org]),
      ),
    );

  /** The integrations of each of `orgs` whose network the caller may read. */
  const listOf = (principal: Principal, orgs: ReadonlyArray<Ids.OrgId>) =>
    authorizer.read(
      principal,
      Effect.fn("Integrations.listOf")(function* (viewer) {
        const readable = yield* viewer.allowedOn("network.read", orgs.map(Access.orgScope));
        const seen = Arr.dedupe(orgs).filter((org) => readable.has(Access.orgScope(org)));
        const found = yield* selectIntegrations(seen);
        return seen.map((organisationId) => ({
          organisationId,
          integrations: found.filter((each) => each.organisationId === organisationId),
        }));
      }),
    );

  const create = Effect.fn("Integrations.create")(function* (
    principal: Principal,
    org: Ids.OrgId,
    { kind, ...input }: IntegrationCreate,
  ) {
    const proof = yield* authorizer.authorize(principal, "integration.write", { org });
    if (kind === "discord") yield* readsAll(principal, org);
    const seen = yield* zoneSeen(kind, { kind, ...input });
    return yield* authorizer.record(
      proof,
      Effect.fn("Integrations.insert")(function* () {
        const sql = yield* WriteSql;
        const row = yield* settle(kind, { kind, ...input });
        const id = yield* Ids.make("int");
        const now = yield* Clock.currentTimeMillis;
        const sealed = yield* seal(org, id, row.credential ?? input.credential);
        yield* sql`
          INSERT INTO integration
            (id, organisation_id, name, kind, address, access_key_id, username,
              credential_secret_version_id, zone_status, zone_status_at, discord_runs,
              discord_deploys, discord_ping_users, discord_ping_roles, discord_history_seq,
              created_at, updated_at)
          VALUES (${id}, ${org}, ${row.name}, ${kind}, ${row.address}, ${row.accessKeyId},
            ${row.username}, ${sealed}, ${seen?.status ?? null}, ${seen?.at ?? null},
            ${row.startsAndStops ? 1 : 0}, ${row.deploys ? 1 : 0}, ${row.pingUsers},
            ${row.pingRoles}, ${yield* historyTop}, ${now}, ${now})
        `.pipe(orTaken(row));
        const integration = yield* fetchIntegration(org, id);
        return { result: integration, events: [yield* changed(integration)] };
      }),
    );
  });

  const update = Effect.fn("Integrations.update")(function* (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
    input: IntegrationUpdate,
  ) {
    const proof = yield* authorizer.authorize(principal, "integration.write", { org });
    const before = yield* readDb.read(fetchIntegration(org, id));
    if (before.kind === "discord" && (input.credential ?? input.discord) !== undefined) {
      yield* readsAll(principal, org);
    }
    const seen = yield* zoneSeen(before.kind, input, before);
    return yield* authorizer.record(
      proof,
      Effect.fn("Integrations.save")(function* () {
        const sql = yield* WriteSql;
        const current = yield* fetchIntegration(org, id);
        if (current.revision !== input.revision) {
          return yield* Writes.stale("The integration", input.revision);
        }
        const row = yield* settle(current.kind, input, current);
        const isMoved = row.address !== current.address;
        if (isMoved) yield* checkMove(current, row.address);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE integration
          SET name = ${row.name}, access_key_id = ${row.accessKeyId}, username = ${row.username},
            discord_runs = ${row.startsAndStops ? 1 : 0}, discord_deploys = ${row.deploys ? 1 : 0},
            discord_ping_users = ${row.pingUsers}, discord_ping_roles = ${row.pingRoles},
            revision = revision + 1, updated_at = ${now}
          WHERE id = ${id}
        `.pipe(orTaken(row));
        // Apart: writing either column at all sends the gateway its configuration again.
        if (isMoved) {
          yield* sql`UPDATE integration SET address = ${row.address} WHERE id = ${id}`.pipe(
            orTaken(row),
          );
        }
        if (row.credential !== undefined) {
          const sealed = yield* seal(org, id, row.credential);
          // A new URL is tried again, though Discord refused the old one.
          yield* sql`
            UPDATE integration
            SET credential_secret_version_id = ${sealed}, delivery_stopped = 0 WHERE id = ${id}`;
        }
        // What was said of the zone through the old token, or of the old zone, no longer holds.
        if (seen !== undefined) {
          yield* sql`
            UPDATE integration SET zone_status = ${seen.status}, zone_status_at = ${seen.at}
            WHERE id = ${id}`;
        }
        const was = current.discord ?? NOTHING_SENT;
        const isTurnedOn =
          (row.startsAndStops && !was.startsAndStops) || (row.deploys && !was.deploys);
        if (current.kind === "discord" && (isMoved || isTurnedOn)) {
          // Another channel starts over, and gets no edit of a message in the old one.
          if (isMoved) yield* sql`DELETE FROM discord_message WHERE integration_id = ${id}`;
          yield* sql`
            UPDATE integration SET discord_history_seq = ${yield* historyTop} WHERE id = ${id}`;
        }
        const isRendered =
          current.kind === "cloudflare" && (isMoved || row.credential !== undefined);
        // A trigger counts servers' domains; the panel's own is in the settings.
        if (isRendered && (yield* panelUsing(id)) !== null) {
          yield* sql`UPDATE installation SET gateway_revision = gateway_revision + 1`;
        }
        const integration = yield* fetchIntegration(org, id);
        return {
          result: integration,
          events: [yield* changed(integration)],
          hotUpdates: isRendered ? [routeSignal.wake] : [],
        };
      }),
    );
  });

  const remove = (principal: Principal, org: Ids.OrgId, id: Ids.IntegrationId) =>
    authorizer.run(
      principal,
      "integration.write",
      { org },
      Effect.fn("Integrations.delete")(function* () {
        const sql = yield* WriteSql;
        yield* fetchIntegration(org, id);
        const claims = yield* claimsOf(id);
        yield* dropUnanswered(id);
        const records = yield* Rows.count(sql`
          SELECT count(*) AS count FROM dns_record r
          WHERE r.integration_id = ${id} AND NOT EXISTS (
            SELECT 1 FROM domain_claim d
            WHERE d.id = r.domain_id AND d.dns_integration_id = ${id} AND d.dns_provision = 1
          )
        `);
        const panel = yield* panelUsing(id);
        const users = [
          ...(panel === null ? [] : [`the panel's certificate for ${panel} issues through it`]),
          ...uses(
            claims.filter(({ isHttp }) => isHttp).length,
            "domain issues",
            "domains issue",
            "through it",
          ),
          ...claims
            .filter(({ isHttp }) => !isHttp)
            .map(
              ({ hostname }) =>
                `${hostname} is kept through it (move it to another integration, or release it)`,
            ),
          ...uses(
            records,
            "DNS record alloco created is",
            "DNS records alloco created are",
            "still to be deleted through it (alloco retries every 10 minutes, and needs the integration to have a token with DNS:Edit on the zone)",
          ),
          ...(yield* backupUsesOf(id)),
        ];
        if (users.length > 0) return yield* inUse(`Still in use: ${users.join(", ")}.`);
        yield* sql`DELETE FROM integration WHERE id = ${id}`;
        const now = yield* Clock.currentTimeMillis;
        return {
          result: undefined,
          events: [resourceDeleted({ scope: Access.orgScope(org), resourceId: id, now })],
        };
      }),
    );

  return { list, listOf, create, update, delete: remove };
});
