/** Node settings for domain claims, under `domains` in `installation.settings_json`. */
import { Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Conflict, Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import * as DnsAddresses from "./DnsAddresses.ts";
import { DEFAULT_RECURSIVE } from "./DnsCheck.ts";

/** Fields are optional on disk: a node that never changed them stores none. */
const Stored = Schema.Struct({
  domainVerification: Schema.optionalKey(Gateway.DomainVerificationPolicy),
  dnsResolvers: Schema.optionalKey(Schema.Array(Schema.String)),
});

const SettingsRow = Schema.Struct({
  domains: Stored.pipe(Schema.fromJsonString, Schema.NullOr),
  domain_settings_revision: Schema.Int,
});

const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));

export const read = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT json_extract(settings_json, '$.domains') AS domains, domain_settings_revision
    FROM installation WHERE singleton = 1
  `,
).pipe(
  Rows.one(SettingsRow),
  Effect.map((row): Gateway.DomainSettings => ({
    domainVerification: row.domains?.domainVerification ?? "required",
    dnsResolvers: row.domains?.dnsResolvers ?? DEFAULT_RECURSIVE,
    revision: row.domain_settings_revision,
  })),
);

const checkResolvers = (resolvers: ReadonlyArray<string>) => {
  const [bad] = Arr.flatMap(resolvers, (address) => {
    const problem = DnsAddresses.resolverProblem(address);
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

/** Saves the fields `edit` names, against the revision it was read at. */
export const write = Effect.fn("DomainSettings.write")(function* (
  edit: Gateway.DomainSettingsUpdate,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const current = yield* read;
  const next = {
    domainVerification: edit.domainVerification ?? current.domainVerification,
    dnsResolvers:
      edit.dnsResolvers === undefined
        ? current.dnsResolvers
        : yield* checkResolvers(edit.dnsResolvers),
  };
  const json = yield* Effect.orDie(encodeStored(next));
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
  return { before: current, after: yield* read };
});
