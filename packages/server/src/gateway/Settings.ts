import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import { canonical } from "./Config.ts";

const Cloudflare = Schema.Struct({ ranges: Schema.Array(Schema.String), fetchedAt: Schema.Int });

export interface Settings {
  /** Reserved panel hostname; tenants cannot claim it. */
  readonly panelHostname: string | null;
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
  panelDnsIntegrationId: Ids.IntegrationId.pipe(Schema.NullOr, Schema.optionalKey),
  panelOriginLock: Schema.Boolean.pipe(Schema.optionalKey),
  cloudflare: Cloudflare.pipe(Schema.NullOr, Schema.optionalKey),
});

const EMPTY: Settings = {
  panelHostname: null,
  panelDnsIntegrationId: null,
  panelOriginLock: false,
  cloudflare: null,
};

const SettingsRow = Schema.Struct({
  gateway: Stored.pipe(Schema.fromJsonString, Schema.NullOr),
  gateway_revision: Schema.Int,
});

const RevisionRow = Schema.Struct({ gateway_revision: Schema.Int });

export const read = SqlClient.SqlClient.use(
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
  SqlClient.SqlClient.use(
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
