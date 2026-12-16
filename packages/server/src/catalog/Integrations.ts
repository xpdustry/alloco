import { Access, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import { CloudflareDns } from "#gateway/CloudflareDns.ts";
import { RouteSignal } from "#gateway/RouteSignal.ts";
import * as GatewaySettings from "#gateway/Settings.ts";
import { NotFound, Conflict, Invalid } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import * as GitUrls from "./GitUrls.ts";
import * as Hostnames from "./Hostnames.ts";
import { canonicalRegistry } from "./Registries.ts";
import * as Zones from "./Zones.ts";

type IntegrationCreate = Omit<Gateway.IntegrationCreate, "credential"> & {
  readonly credential: Redacted.Redacted<string>;
};

type IntegrationUpdate = Omit<Gateway.IntegrationUpdate, "credential"> & {
  readonly credential?: Redacted.Redacted<string>;
};

type WriteFailure = Conflict | NotFound | Invalid;

interface Shape {
  readonly list: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Gateway.Integration>>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Creates an integration with a write-only credential sealed inside the commit transaction. A
   * `cloudflare` token is first checked against its zone at Cloudflare.
   */
  readonly create: (
    principal: Principal,
    org: Ids.OrgId,
    input: IntegrationCreate,
  ) => Effect.Effect<Gateway.Integration, RunFailure<WriteFailure>>;
  readonly update: (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
    input: IntegrationUpdate,
  ) => Effect.Effect<Gateway.Integration, RunFailure<WriteFailure>>;
  readonly delete: (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
  ) => Effect.Effect<void, RunFailure<NotFound | Conflict>>;
}

export class Integrations extends Context.Service<Integrations, Shape>()(
  "alloco/catalog/Integrations",
) {}

const MAX_NAME = 64;
const MAX_CREDENTIAL = 1024;
const MAX_ACCESS_KEY_ID = 128;
const MAX_USERNAME = 256;

const IntegrationRow = Schema.Struct({
  id: Ids.IntegrationId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  kind: Gateway.IntegrationKind,
  address: Schema.String,
  access_key_id: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  has_credential: Schema.Literals([0, 1]),
  revision: Schema.Int,
  created_at: Schema.Int,
  updated_at: Schema.Int,
});

const integrationOf = (row: typeof IntegrationRow.Type): Gateway.Integration => ({
  id: row.id,
  organisationId: row.organisation_id,
  name: row.name,
  kind: row.kind,
  address: row.address,
  accessKeyId: row.access_key_id,
  username: row.username,
  hasCredential: row.has_credential === 1,
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
  updatedAt: DateTime.makeUnsafe(row.updated_at),
});

const selectIntegrations = (org: Ids.OrgId, id?: Ids.IntegrationId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT id, organisation_id, name, kind, address, access_key_id, username,
        credential_secret_version_id IS NOT NULL AS has_credential, revision, created_at, updated_at
      FROM integration
      WHERE organisation_id = ${org} ${id === undefined ? sql`` : sql`AND id = ${id}`}
      ORDER BY name
    `.pipe(Rows.all(IntegrationRow), Effect.map(Arr.map(integrationOf))),
  );

export const fetchIntegration = (org: Ids.OrgId, id: Ids.IntegrationId) =>
  Effect.flatMap(
    selectIntegrations(org, id),
    Rows.firstOr(() => NotFound.make({ resource: id })),
  );

const orgIn = (scope: Access.TenantScope) => {
  const place = Access.parseScope(scope);
  return place.kind === "org"
    ? Effect.succeed(place.id)
    : Effect.fail(NotFound.make({ resource: scope }));
};

const checkRevision = (current: Gateway.Integration, revision: number) =>
  current.revision === revision
    ? Effect.void
    : Effect.fail(
        Conflict.make({
          code: "stale_revision",
          detail: `The integration changed (revision ${current.revision}). Reload and retry.`,
        }),
      );

const uses = (count: number, one: string, many: string, rest: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many} ${rest}`];

const invalid = (detail: string) =>
  Effect.fail(Invalid.make({ code: "invalid_integration", detail }));

const checkName = (name: string) => {
  const trimmed = Str.trim(name);
  return trimmed === "" || trimmed.length > MAX_NAME
    ? invalid(`Use 1–${MAX_NAME} characters for the name.`)
    : Effect.succeed(trimmed);
};

const checkZone = (address: string) => {
  const checked = Hostnames.check(address);
  if ("problem" in checked) {
    return invalid(`Zone: ${checked.problem}`);
  }
  return checked.wildcard
    ? invalid("The zone cannot be a wildcard.")
    : Effect.succeed(checked.hostname);
};

const checkGitAddress = (address: string) => {
  const checked = GitUrls.canonical(address);
  return "problem" in checked
    ? invalid(`Address: ${checked.problem}`)
    : Effect.succeed(checked.url);
};

const checkS3Address = (address: string) => {
  const trimmed = Str.trim(address);
  const url = URL.parse(trimmed);
  const bad =
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    /[?#]/u.test(trimmed);
  return bad
    ? invalid(
        "Use an HTTP or HTTPS address such as https://s3.example.com:9000. Omit paths, credentials, queries and fragments.",
      )
    : Effect.succeed(url.origin);
};

/** A registry as image references name it: `host[:port]`, an optional `https://` and `/` dropped. */
const checkRegistryAddress = (address: string) => {
  const trimmed = Str.trim(address)
    .replace(/^https:\/\//u, "")
    .replace(/\/+$/u, "");
  const valid = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/iu.test(trimmed);
  return valid
    ? Effect.succeed(canonicalRegistry(trimmed))
    : invalid(
        "Use the registry's host as image names spell it, such as ghcr.io, registry.example.com:5000 or docker.io. Omit paths and credentials.",
      );
};

const checkAddress = (kind: Gateway.IntegrationKind, address: string) => {
  switch (kind) {
    case "cloudflare":
      return checkZone(address);
    case "git":
      return checkGitAddress(address);
    case "s3":
      return checkS3Address(address);
    case "registry":
      return checkRegistryAddress(address);
  }
};

const checkCredential = (credential: Redacted.Redacted<string>) => {
  const value = Redacted.value(credential);
  return value === "" || value.length > MAX_CREDENTIAL || /\s/u.test(value)
    ? invalid(`The credential must be 1–${MAX_CREDENTIAL} characters with no spaces.`)
    : Effect.succeed(credential);
};

const checkAccount = (
  kind: Gateway.IntegrationKind,
  field: "accessKeyId" | "username",
  value: string | undefined,
) => {
  const s3 = field === "accessKeyId";
  if (kind !== (s3 ? "s3" : "registry")) {
    if (value === undefined) return Effect.succeed(null);
    return invalid(
      s3
        ? "Only S3 integrations accept an access key ID."
        : "Only registry integrations accept a username.",
    );
  }
  const trimmed = Str.trim(value ?? "");
  const max = s3 ? MAX_ACCESS_KEY_ID : MAX_USERNAME;
  const label = s3 ? "access key ID" : "username";
  return trimmed === "" || trimmed.length > max || /\s/u.test(trimmed)
    ? invalid(`The ${label} must be 1–${max} characters with no spaces.`)
    : Effect.succeed(trimmed);
};

/** One set of credentials per registry and organisation, so a pull never has to choose. */
const refuseTakenRegistry = (
  org: Ids.OrgId,
  kind: Gateway.IntegrationKind,
  address: string,
  except: Ids.IntegrationId | null,
) =>
  kind !== "registry"
    ? Effect.void
    : SqlClient.SqlClient.use((sql) =>
        Rows.count(sql`
          SELECT count(*) AS count FROM integration
          WHERE organisation_id = ${org} AND kind = 'registry' AND address = ${address}
            AND id IS NOT ${except}
        `),
      ).pipe(
        Effect.filterOrFail(
          (taken) => taken === 0,
          () =>
            Conflict.make({
              code: "registry_taken",
              detail: `Another registry integration already signs in to ${address}.`,
            }),
        ),
        Effect.asVoid,
      );

const HostnameRow = Schema.Struct({ hostname: Schema.String });

const backupUsesOf = Effect.fn("Integrations.backupUsesOf")(function* (id: Ids.IntegrationId) {
  const sql = yield* SqlClient.SqlClient;
  const policies = yield* Rows.count(sql`
    SELECT count(*) AS count FROM backup_policy WHERE destination_integration_id = ${id}
  `);
  // Hardcodes `BackupSteps.STEPS.store` and `StoreInput` path (pinned in `Backups.test.ts`).
  const pending = yield* Rows.count(sql`
    SELECT count(*) AS count FROM operation_step s
    JOIN operation o ON o.id = s.operation_id AND o.finished_at IS NULL
    WHERE s.tag = 'lifecycle.backup.store'
      AND s.state NOT IN ('done', 'skipped')
      AND s.checkpoint_json ->> '$.input.destination.integrationId' = ${id}
      AND NOT EXISTS (
        SELECT 1 FROM backup b WHERE b.id = s.checkpoint_json ->> '$.input.backupId'
      )
  `);
  const backups = yield* Rows.count(sql`
    SELECT count(*) AS count FROM backup WHERE destination_integration_id = ${id}
  `);
  return [
    ...uses(policies, "backup policy sends", "backup policies send", "to it"),
    ...uses(pending, "backup is", "backups are", "still being made for it"),
    ...uses(backups, "backup is", "backups are", "kept in it"),
  ];
});

const checkAttached = Effect.fn("Integrations.checkAttached")(function* (
  id: Ids.IntegrationId,
  zone: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const records = yield* Rows.count(
    sql`SELECT count(*) AS count FROM dns_record WHERE integration_id = ${id}`,
  );
  if (records > 0) {
    return yield* Conflict.make({
      code: "integration_in_use",
      detail: `The zone cannot change while alloco keeps ${records} DNS ${records === 1 ? "record" : "records"} in it. Turn off DNS provisioning on its domains, and release or move its TCP and UDP ports' domains, first.`,
    });
  }
  const claimed = yield* sql`
    SELECT hostname FROM domain_claim WHERE dns_integration_id = ${id}
  `.pipe(Rows.all(HostnameRow));
  const panel = yield* panelUsing(id);
  const attached = panel === null ? claimed : [...claimed, { hostname: panel }];
  const outside = Arr.findFirst(attached, (row) => !Zones.covers(zone, row.hostname));
  if (outside._tag === "Some") {
    return yield* Invalid.make({
      code: "invalid_integration",
      detail: `${outside.value.hostname} uses this integration and lies outside ${zone}.`,
    });
  }
});

/** The panel hostname when its certificate issues through `id`, else `null`. */
const panelUsing = (id: Ids.IntegrationId) =>
  Effect.map(GatewaySettings.read, ({ settings }) =>
    settings.panelDnsIntegrationId === id ? settings.panelHostname : null,
  );

const refuseTakenName = (org: Ids.OrgId, name: string, except: Ids.IntegrationId | null) =>
  SqlClient.SqlClient.use((sql) =>
    Rows.count(sql`
      SELECT count(*) AS count FROM integration
      WHERE organisation_id = ${org} AND name = ${name} AND id IS NOT ${except}
    `),
  ).pipe(
    Effect.filterOrFail(
      (taken) => taken === 0,
      () => Conflict.make({ code: "name_taken", detail: `${name} is already in use.` }),
    ),
  );

const CredentialRow = Schema.Struct({ credential: Schema.NullOr(Ids.SecretVersionId) });

const credentialOf = (id: Ids.IntegrationId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT credential_secret_version_id AS credential FROM integration WHERE id = ${id}`.pipe(
      Rows.oneOr(CredentialRow, () => NotFound.make({ resource: id })),
    ),
  );

/** What Cloudflare called an integration's zone, and when. */
interface ZoneSeen {
  readonly status: string;
  readonly at: number;
}

/** What a `cloudflare` save changes that its token must be checked against, if anything. */
interface TokenCheck {
  readonly zone: string;
  readonly token: Redacted.Redacted<string> | Ids.SecretVersionId;
}

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const routeSignal = yield* RouteSignal;
  const readDb = yield* ReadDb;
  const cloudflare = yield* CloudflareDns;

  /**
   * Proves the token reads `zone` (`Zone:Read`) and its records, outside any write transaction, and
   * returns the status Cloudflare holds the zone in, and when it was asked.
   */
  const verifyToken = Effect.fn("Integrations.verifyToken")(function* (check: TokenCheck) {
    const token = Redacted.isRedacted(check.token)
      ? check.token
      : yield* Effect.orDie(secrets.decryptVersion(check.token));
    // Only reads are checked: no write-free way to ask Cloudflare for DNS:Edit is documented.
    const needs = `Saving checks that the token can read ${check.zone} and its DNS records. Publishing them also needs DNS:Edit.`;
    const at = yield* Clock.currentTimeMillis;
    const seen = yield* Effect.flatMap(cloudflare.readZone(token, check.zone), (found) =>
      Effect.as(cloudflare.listRecords(token, found.id, check.zone), found.status),
    ).pipe(
      Effect.catchTags({
        CloudflareDnsError: (error) =>
          Invalid.make({
            code: "invalid_integration",
            detail:
              error.status !== undefined && error.status < 500
                ? `Cloudflare refused the token for ${check.zone}: ${error.detail}. ${needs}`
                : `Cloudflare could not be asked about the token for ${check.zone} (${error.detail}). Try again.`,
          }),
      }),
    );
    const observed: ZoneSeen = { status: seen, at };
    return observed;
  });

  const changed = (org: Ids.OrgId, integration: Gateway.Integration, now: number) =>
    resourceChanged({
      scope: Access.orgScope(org),
      resourceId: integration.id,
      revision: integration.revision,
      kind: "integration",
      now,
    });

  const seal = (org: Ids.OrgId, id: Ids.IntegrationId, credential: Redacted.Redacted<string>) =>
    secrets.createVersion({
      scope: `org:${org}`,
      keyName: `integration:${id}`,
      plaintext: credential,
    });

  /** Updates address/credentials and returns true if Caddy must be woken (Cloudflare zone or token changed). */
  const writeRendered = Effect.fn("Integrations.writeRendered")(function* (
    org: Ids.OrgId,
    current: Gateway.Integration,
    input: IntegrationUpdate,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const rendered = current.kind === "cloudflare";
    const address =
      input.address === undefined
        ? current.address
        : yield* checkAddress(current.kind, input.address);
    if (address !== current.address) {
      if (rendered) yield* checkAttached(current.id, address);
      // Refuse changing S3 endpoints while backups reference them so existing archives stay reachable.
      const backups = current.kind === "s3" ? yield* backupUsesOf(current.id) : [];
      if (backups.length > 0) {
        return yield* Conflict.make({
          code: "integration_in_use",
          detail: `The endpoint cannot change while backups use it: ${Arr.join(backups, ", ")}. Rotate its credentials instead, or add an integration for the new endpoint.`,
        });
      }
      yield* refuseTakenRegistry(org, current.kind, address, current.id);
      yield* sql`UPDATE integration SET address = ${address} WHERE id = ${current.id}`;
    }
    if (input.accessKeyId !== undefined) {
      const accessKeyId = yield* checkAccount(current.kind, "accessKeyId", input.accessKeyId);
      yield* sql`UPDATE integration SET access_key_id = ${accessKeyId} WHERE id = ${current.id}`;
    }
    if (input.username !== undefined) {
      const username = yield* checkAccount(current.kind, "username", input.username);
      yield* sql`UPDATE integration SET username = ${username} WHERE id = ${current.id}`;
    }
    if (input.credential !== undefined) {
      const credential = yield* checkCredential(input.credential);
      const sealed = yield* seal(org, current.id, credential);
      yield* sql`
        UPDATE integration SET credential_secret_version_id = ${sealed} WHERE id = ${current.id}
      `;
    }
    const touched = rendered && (input.credential !== undefined || address !== current.address);
    // `integration_gateway_update` only sees tenant domains; the panel's lives in settings_json.
    if (touched && (yield* panelUsing(current.id)) !== null) {
      yield* sql`UPDATE installation SET gateway_revision = gateway_revision + 1`;
    }
    return touched;
  });

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.orgScope(org) }),
        selectIntegrations(org),
      ),
    );

  const create: Shape["create"] = Effect.fn("Integrations.create")(function* (
    principal: Principal,
    org: Ids.OrgId,
    input: IntegrationCreate,
  ) {
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.orgScope(org),
    });
    const seen =
      input.kind === "cloudflare"
        ? yield* verifyToken({
            zone: yield* checkZone(input.address),
            token: yield* checkCredential(input.credential),
          })
        : undefined;
    return yield* authorizer.record(
      proof,
      Effect.fn("Integrations.createCommit")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* orgIn(proof.targets.scope);
        const name = yield* checkName(input.name);
        yield* refuseTakenName(target, name, null);
        const address = yield* checkAddress(input.kind, input.address);
        const accessKeyId = yield* checkAccount(input.kind, "accessKeyId", input.accessKeyId);
        const username = yield* checkAccount(input.kind, "username", input.username);
        yield* refuseTakenRegistry(target, input.kind, address, null);
        const credential = yield* checkCredential(input.credential);
        const id = yield* Ids.make("int");
        const now = yield* Clock.currentTimeMillis;
        const sealed = yield* seal(target, id, credential);
        yield* sql`
          INSERT INTO integration
            (id, organisation_id, name, kind, address, access_key_id, username,
              credential_secret_version_id, zone_status, zone_status_at, created_at, updated_at)
          VALUES (${id}, ${target}, ${name}, ${input.kind}, ${address}, ${accessKeyId}, ${username},
            ${sealed},
            ${seen?.status ?? null}, ${seen?.at ?? null}, ${now}, ${now})
        `;
        const integration = yield* fetchIntegration(target, id);
        return {
          result: integration,
          events: [changed(target, integration, now)],
        };
      }),
    );
  });

  /** The zone and token a `cloudflare` update leaves in place, when it changes either. */
  const tokenCheckOf = Effect.fn("Integrations.tokenCheckOf")(function* (
    org: Ids.OrgId,
    id: Ids.IntegrationId,
    input: IntegrationUpdate,
  ) {
    const current = yield* readDb.read(fetchIntegration(org, id));
    if (current.kind !== "cloudflare") return undefined;
    const zone = input.address === undefined ? current.address : yield* checkZone(input.address);
    if (zone === current.address && input.credential === undefined) return undefined;
    if (input.credential !== undefined) {
      return { zone, token: yield* checkCredential(input.credential) };
    }
    const { credential } = yield* readDb.read(credentialOf(id));
    return credential === null ? undefined : { zone, token: credential };
  });

  const update: Shape["update"] = Effect.fn("Integrations.update")(function* (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
    input: IntegrationUpdate,
  ) {
    const proof = yield* authorizer.authorize(principal, "network.write", {
      scope: Access.orgScope(org),
    });
    const check = yield* tokenCheckOf(org, id, input);
    const seen = check === undefined ? undefined : yield* verifyToken(check);
    return yield* authorizer.record(
      proof,
      Effect.fn("Integrations.updateCommit")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* orgIn(proof.targets.scope);
        const current = yield* fetchIntegration(target, id);
        yield* checkRevision(current, input.revision);
        const name = input.name === undefined ? current.name : yield* checkName(input.name);
        yield* refuseTakenName(target, name, id);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE integration SET name = ${name}, revision = revision + 1, updated_at = ${now}
          WHERE id = ${id} AND organisation_id = ${target}
        `;
        const rendered = yield* writeRendered(target, current, input);
        // A new zone or token starts over: what was said through the old one is about another zone.
        if (seen !== undefined) {
          yield* sql`
            UPDATE integration SET zone_status = ${seen.status}, zone_status_at = ${seen.at}
            WHERE id = ${id}
          `;
        }
        const integration = yield* fetchIntegration(target, id);
        return {
          result: integration,
          events: [changed(target, integration, now)],
          hotUpdates: rendered ? [routeSignal.wake] : [],
        };
      }),
    );
  });

  const remove: Shape["delete"] = (principal, org, id) =>
    authorizer.run(
      principal,
      "network.write",
      { scope: Access.orgScope(org) },
      Effect.fn("Integrations.delete")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* orgIn(proof.targets.scope);
        yield* fetchIntegration(target, id);
        const domains = yield* Rows.count(
          sql`
            SELECT count(*) AS count FROM domain_claim
            WHERE dns_integration_id = ${id} AND kind = 'http'
          `,
        );
        const direct = yield* Rows.count(
          sql`
            SELECT count(*) AS count FROM domain_claim
            WHERE dns_integration_id = ${id} AND kind = 'direct'
          `,
        );
        const records = yield* Rows.count(
          sql`SELECT count(*) AS count FROM dns_record WHERE integration_id = ${id}`,
        );
        const panel = yield* panelUsing(id);
        const users = [
          ...(panel === null ? [] : [`the panel's certificate for ${panel} issues through it`]),
          ...uses(domains, "domain issues", "domains issue", "through it"),
          ...uses(
            direct,
            "TCP or UDP port's domain is",
            "TCP or UDP ports' domains are",
            "kept through it",
          ),
          ...uses(
            records,
            "DNS record alloco created is",
            "DNS records alloco created are",
            "still to be deleted through it; alloco deletes them shortly",
          ),
          ...(yield* backupUsesOf(id)),
        ];
        if (users.length > 0) {
          return yield* Conflict.make({
            code: "integration_in_use",
            detail: `Still in use: ${Arr.join(users, ", ")}.`,
          });
        }
        yield* sql`DELETE FROM integration WHERE id = ${id} AND organisation_id = ${target}`;
        const now = yield* Clock.currentTimeMillis;
        return {
          result: undefined,
          events: [resourceDeleted({ scope: Access.orgScope(target), resourceId: id, now })],
        };
      }),
    );

  return Integrations.of({ list, create, update, delete: remove });
});

export const layer = Layer.effect(Integrations, make);
