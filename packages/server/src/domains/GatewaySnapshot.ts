import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import * as GatewayConfig from "./CaddyConfig.ts";
import type { CaddySyncOptions } from "./CaddySync.ts";
import { type FenceRow, selectFences } from "./GatewayFences.ts";
import * as GatewaySettings from "./GatewaySettings.ts";

const ClaimRow = Schema.Struct({
  id: Ids.DomainClaimId,
  hostname: Schema.String,
  acme_state: Schema.Literals(["waiting_for_dns", "active"]),
  origin_lock: Schema.Literals([0, 1]),
  unit_id: Schema.String,
  bridge_ip: Schema.String,
  container_port: Schema.Int,
  credential: Schema.NullOr(Ids.SecretVersionId),
  redirect_to: Schema.NullOr(Schema.String),
  redirect_status: Schema.NullOr(Schema.Literals([301, 302, 307, 308])),
  redirect_preserve_path: Schema.NullOr(Schema.Literals([0, 1])),
});

const PathRow = Schema.Struct({
  claim_id: Ids.DomainClaimId,
  path: Schema.String,
  strip_prefix: Schema.Literals([0, 1]),
  unit_id: Schema.String,
  bridge_ip: Schema.String,
  container_port: Schema.Int,
});

type PathRow = typeof PathRow.Type;

type RouteRow = typeof ClaimRow.Type & { readonly paths: ReadonlyArray<PathRow> };

export interface Snapshot {
  readonly revision: number;
  readonly settings: GatewaySettings.Settings;
  readonly routes: ReadonlyArray<RouteRow>;
  readonly fences: ReadonlyArray<FenceRow>;
  /** Token version of the panel's DNS-01 integration. */
  readonly panelCredential: Ids.SecretVersionId | null;
}

/** Selects only `active` claims so `waiting_for_dns` domains never decrypt DNS credentials. */
const selectClaims = ReadSql.use(
  (sql) => sql`
    SELECT d.id, d.hostname, d.acme_state, d.origin_lock, u.id AS unit_id, u.bridge_ip,
      p.container_port, i.credential_secret_version_id AS credential,
      d.redirect_to, d.redirect_status, d.redirect_preserve_path
    FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
    LEFT JOIN integration i ON i.id = d.dns_integration_id
    WHERE d.kind = 'http' AND d.acme_state = 'active'
    ORDER BY d.hostname
  `,
).pipe(Rows.all(ClaimRow));

/**
 * Path routes of active claims to live HTTP ports of the claim's own organisation: a route whose
 * target left it is never rendered, whatever let it be stored.
 */
const selectPaths = ReadSql.use(
  (sql) => sql`
    SELECT r.claim_id, r.path, r.strip_prefix, tu.id AS unit_id, tu.bridge_ip, tp.container_port
    FROM domain_route r
    JOIN domain_claim d ON d.id = r.claim_id AND d.kind = 'http' AND d.acme_state = 'active'
      AND d.redirect_to IS NULL
    JOIN unit_port dp ON dp.id = d.port_id
    JOIN unit du ON du.id = dp.unit_id
    JOIN project dj ON dj.id = du.project_id
    JOIN unit_port tp ON tp.id = r.port_id AND tp.http = 1 AND tp.protocol = 'tcp'
    JOIN unit tu ON tu.id = tp.unit_id AND tu.deleted_at IS NULL
    JOIN project tj ON tj.id = tu.project_id AND tj.organisation_id = dj.organisation_id
    ORDER BY r.claim_id, r.path
  `,
).pipe(Rows.all(PathRow));

const selectRoutes = Effect.zipWith(selectClaims, selectPaths, (claims, paths) =>
  Arr.map(claims, (claim): RouteRow => ({
    ...claim,
    paths: Arr.filter(paths, (path) => path.claim_id === claim.id),
  })),
);

const CredentialRow = Schema.Struct({ credential: Schema.NullOr(Ids.SecretVersionId) });

const selectCredential = (integration: Ids.IntegrationId | null) =>
  integration === null
    ? Effect.succeed(null)
    : ReadSql.use(
        (sql) => sql`
          SELECT credential_secret_version_id AS credential FROM integration
          WHERE id = ${integration}
        `,
      ).pipe(
        Rows.oneOption(CredentialRow),
        Effect.map((row) => (row._tag === "None" ? null : row.value.credential)),
      );

const tlsLogBeside = (accessLog: string) =>
  `${accessLog.slice(0, accessLog.lastIndexOf("/"))}/tls.log`;

interface GatewaySnapshotsDependencies {
  readonly options: CaddySyncOptions;
  readonly installation: string;
  readonly proxyToken: Redacted.Redacted<string>;
}

export const makeGatewaySnapshots = Effect.fnUntraced(function* ({
  options,
  installation,
  proxyToken,
}: GatewaySnapshotsDependencies) {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;

  const accessLog = options.accessLog ?? GatewayConfig.ACCESS_LOG;

  const tlsLog = options.tlsLog ?? tlsLogBeside(accessLog);

  const readSnapshot = readDb
    .snapshotRead(
      "gateway",
      Effect.gen(function* () {
        const stored = yield* GatewaySettings.read;
        const routes = yield* selectRoutes;
        const fences = yield* selectFences;
        const panelCredential =
          stored.settings.panelHostname === null
            ? null
            : yield* selectCredential(stored.settings.panelDnsIntegrationId);
        return { stored, routes, fences, panelCredential };
      }),
    )
    .pipe(
      Effect.map(({ value }): Snapshot => ({
        revision: value.stored.revision,
        settings: value.stored.settings,
        routes: value.routes,
        fences: value.fences,
        panelCredential: value.panelCredential,
      })),
    );

  const desiredOf = Effect.fn("CaddySync.desiredOf")(function* (snapshot: Snapshot) {
    const ids = Arr.dedupe([
      ...(snapshot.panelCredential === null ? [] : [snapshot.panelCredential]),
      ...Arr.flatMap(snapshot.routes, (row) => (row.credential === null ? [] : [row.credential])),
    ]);
    const opened = yield* Effect.forEach(
      ids,
      (id) => Effect.map(secrets.decryptVersion(id), (token) => [id, token] as const),
      { concurrency: 1 },
    );
    const tokens = new Map(opened);
    const domains = Arr.map(snapshot.routes, (row): GatewayConfig.DomainRoute => ({
      hostname: row.hostname,
      upstream: { ip: row.bridge_ip, port: row.container_port, unit: row.unit_id },
      acmeState: row.acme_state,
      dnsToken: row.credential === null ? null : (tokens.get(row.credential) ?? null),
      originLock: row.origin_lock === 1,
      redirect:
        row.redirect_to === null || row.redirect_status === null
          ? null
          : {
              to: row.redirect_to,
              status: row.redirect_status,
              preservePath: row.redirect_preserve_path === 1,
            },
      paths: Arr.map(row.paths, (path) => ({
        path: path.path,
        upstream: { ip: path.bridge_ip, port: path.container_port, unit: path.unit_id },
        stripPrefix: path.strip_prefix === 1,
      })),
    }));
    const desired: GatewayConfig.Desired = {
      installation,
      adminSocket: options.adminSocket,
      panel: {
        hostname: snapshot.settings.panelHostname,
        port: options.panelPort,
        proxyToken,
        dnsToken:
          snapshot.panelCredential === null ? null : (tokens.get(snapshot.panelCredential) ?? null),
        originLock: snapshot.settings.panelOriginLock,
      },
      cloudflare: snapshot.settings.cloudflare?.ranges ?? [],
      domains,
      accessLog,
      tlsLog,
      gatewayPorts: options.gatewayPorts,
    };
    return {
      desired,
      secrets: [Redacted.value(proxyToken), ...Arr.map([...tokens.values()], Redacted.value)],
    };
  });

  return { readSnapshot, desiredOf };
});
