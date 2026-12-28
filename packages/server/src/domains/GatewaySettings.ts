import { DnsResolvers, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { canonical } from "./CaddyConfig.ts";
import { DEFAULT_RECURSIVE } from "./DnsCheck.ts";

const Cloudflare = Schema.Struct({ ranges: Schema.Array(Schema.String), fetchedAt: Schema.Int });

/** An address the panel left, and until when a browser may still send it a session. */
const FormerPanel = Schema.Struct({ hostname: Schema.String, until: Schema.Int });

export interface Settings {
  /** Reserved panel hostname; tenants cannot claim it. */
  readonly panelHostname: string | null;
  /** Reserved as well, until the sessions signed in there have expired. */
  readonly formerPanels: ReadonlyArray<typeof FormerPanel.Type>;
  /** Cloudflare integration issuing the panel's certificate over DNS-01; `null` for HTTP-01. */
  readonly panelDnsIntegrationId: Ids.IntegrationId | null;
  /** Refuses panel requests from outside Cloudflare's edge. */
  readonly panelOriginLock: boolean;
  /** Cached Cloudflare edge CIDRs persisted across offline restarts. */
  readonly cloudflare: typeof Cloudflare.Type | null;
}

/** Fields are optional on disk because other zones share `settings_json` and older rows predate some keys. */
const Stored = Schema.Struct({
  panelHostname: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  formerPanels: Schema.Array(FormerPanel).pipe(Schema.optionalKey),
  panelDnsIntegrationId: Ids.IntegrationId.pipe(Schema.NullOr, Schema.optionalKey),
  panelOriginLock: Schema.Boolean.pipe(Schema.optionalKey),
  cloudflare: Cloudflare.pipe(Schema.NullOr, Schema.optionalKey),
});

const EMPTY: Settings = {
  panelHostname: null,
  formerPanels: [],
  panelDnsIntegrationId: null,
  panelOriginLock: false,
  cloudflare: null,
};

const SettingsRow = Schema.Struct({
  gateway: Stored.pipe(Schema.fromJsonString, Schema.NullOr),
  gateway_revision: Schema.Int,
});

const RevisionRow = Schema.Struct({ gateway_revision: Schema.Int });

export const read = ReadSql.use(
  (sql) => sql`
    SELECT json_extract(settings_json, '$.gateway') AS gateway, gateway_revision
    FROM installation WHERE singleton = 1
  `,
).pipe(
  Rows.one(SettingsRow),
  Effect.map((row) => ({
    settings: { ...EMPTY, ...row.gateway },
    revision: row.gateway_revision,
  })),
);

export const write = (settings: Settings, now: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE installation
      SET settings_json = json_set(settings_json, '$.gateway', json(${canonical(settings)})),
        gateway_revision = gateway_revision + 1, updated_at = ${now}
      WHERE singleton = 1
      RETURNING gateway_revision
    `,
  ).pipe(
    Rows.one(RevisionRow),
    Effect.map((row) => row.gateway_revision),
  );

/**
 * The config Caddy ran before a log release, sealed as it holds DNS tokens, and the hash of the
 * release's step: kept apart from `$.gateway` so writing it moves no gateway revision.
 */
const Release = Schema.Struct({
  hash: Schema.String,
  step: Schema.String,
  sealed: Schema.Uint8ArrayFromBase64,
});
export type Release = typeof Release.Type;

const ReleaseRow = Schema.Struct({ release: Schema.Unknown });
const decodeRelease = Schema.decodeUnknownEffect(Schema.NullOr(Schema.fromJsonString(Release)));
const encodeRelease = Schema.encodeEffect(Schema.fromJsonString(Release));

/** Fails with a `SchemaError` on a malformed release, which a restart can drop rather than die on. */
export const readRelease = ReadSql.use(
  (sql) => sql`
    SELECT json_extract(settings_json, '$.gatewayRelease') AS release
    FROM installation WHERE singleton = 1
  `,
).pipe(
  Rows.one(ReleaseRow),
  Effect.flatMap((row) => decodeRelease(row.release)),
  Effect.map(Option.fromNullishOr),
);

export const writeRelease = Effect.fn("GatewaySettings.writeRelease")(function* (
  release: Option.Option<Release>,
) {
  const sql = yield* WriteSql;
  if (Option.isNone(release)) {
    yield* sql`
      UPDATE installation SET settings_json = json_remove(settings_json, '$.gatewayRelease')
      WHERE singleton = 1
    `;
    return;
  }
  const encoded = yield* encodeRelease(release.value);
  yield* sql`
    UPDATE installation SET settings_json = json_set(settings_json, '$.gatewayRelease', json(${encoded}))
    WHERE singleton = 1
  `;
});

/** Node settings for domain claims, under `domains` in `installation.settings_json`. */
const StoredDomains = Schema.Struct({
  dnsResolvers: Schema.optionalKey(Schema.Array(Schema.String)),
});

const DomainSettingsRow = Schema.Struct({
  domains: StoredDomains.pipe(Schema.fromJsonString, Schema.NullOr),
  domain_settings_revision: Schema.Int,
});

const encodeStoredDomains = Schema.encodeEffect(Schema.fromJsonString(StoredDomains));

export const readDomains = ReadSql.use(
  (sql) => sql`
    SELECT json_extract(settings_json, '$.domains') AS domains, domain_settings_revision
    FROM installation WHERE singleton = 1
  `,
).pipe(
  Rows.one(DomainSettingsRow),
  Effect.map((row): Gateway.DomainSettings => ({
    dnsResolvers: row.domains?.dnsResolvers ?? DEFAULT_RECURSIVE,
    revision: row.domain_settings_revision,
  })),
);

const checkResolvers = (resolvers: ReadonlyArray<string>) => {
  const [bad] = Arr.flatMap(resolvers, (address) => {
    const problem = DnsResolvers.problem(address);
    return problem === undefined ? [] : [`${address} ${problem}`];
  });
  return bad === undefined
    ? Effect.succeed(Arr.dedupe(resolvers))
    : Effect.fail(
        Invalid.make({
          code: "invalid_domain",
          detail: `${bad}. Name each DNS resolver by the IPv4 or IPv6 address it listens on.`,
        }),
      );
};

/** Saves the domain settings `edit` names, against the revision it was read at. */
export const writeDomains = Effect.fn("GatewaySettings.writeDomains")(function* (
  edit: Gateway.DomainSettingsUpdate,
  now: number,
) {
  const sql = yield* WriteSql;
  const current = yield* readDomains;
  const next = { dnsResolvers: yield* checkResolvers(edit.dnsResolvers) };
  const json = yield* Effect.orDie(encodeStoredDomains(next));
  const updated = yield* sql`
    UPDATE installation
    SET settings_json = json_set(settings_json, '$.domains', json(${json})),
      domain_settings_revision = domain_settings_revision + 1, updated_at = ${now}
    WHERE singleton = 1 AND domain_settings_revision = ${edit.revision}
    RETURNING singleton
  `;
  if (updated.length === 0) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The domain settings changed since revision ${edit.revision}. Reload and retry.`,
    });
  }
  return { before: current, after: yield* readDomains };
});
