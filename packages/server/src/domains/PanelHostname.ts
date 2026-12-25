import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { SESSION_TTL_MS } from "#access/Authenticator.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { requireDnsIntegration } from "./ClaimRules.ts";
import { invalid, waitingClaimsGone } from "./DomainRows.ts";
import type { Domains } from "./DomainService.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import * as Hostnames from "./Hostnames.ts";
import { RouteSignal } from "./RouteSignal.ts";

const OwnerRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** Requires `id` to be some organisation's Cloudflare integration whose zone holds the panel's `hostname`. */
const requirePanelIntegration = Effect.fn("Domains.requirePanelIntegration")(function* (
  id: Ids.IntegrationId,
  hostname: string,
) {
  const sql = yield* ReadSql;
  const owner = yield* sql`SELECT organisation_id FROM integration WHERE id = ${id}`.pipe(
    Rows.oneOption(OwnerRow),
  );
  if (owner._tag === "None") return yield* invalid(hostname, "No integration has this ID.");
  yield* requireDnsIntegration(owner.value.organisation_id, id, hostname);
});

const PanelOverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  held: Schema.Literals([0, 1]),
});

/** Validates a panel hostname, rejecting overlaps that hold their hostname and deleting the claims that only wait. */
const panelHostnameOf = Effect.fn("Domains.panelHostnameOf")(function* (input: string) {
  const sql = yield* WriteSql;
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (checked.wildcard) return yield* invalid(input, "The panel needs one exact hostname.");
  const { hostname } = checked;
  const parent = Str.slice(hostname.indexOf(".") + 1)(hostname);
  const claimed = yield* sql`
    SELECT d.id, p.unit_id, (d.verified_at IS NOT NULL OR d.held_at IS NOT NULL) AS held
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.hostname IN (${hostname}, ${`*.${parent}`})
  `.pipe(Rows.all(PanelOverlapRow));
  if (Arr.some(claimed, (row) => row.held === 1)) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `A domain on this node already holds ${hostname}.`,
    });
  }
  if (claimed.length > 0) {
    yield* sql`DELETE FROM domain_claim WHERE ${sql.in(
      "id",
      Arr.map(claimed, (row) => row.id),
    )}`;
  }
  return { hostname, dropped: claimed };
});

/**
 * The addresses to keep from being claimed once the panel answers at `hostname`: whoever serves one
 * receives the session cookie of each browser that signed in there and still opens it.
 */
const formerPanelsOf = (
  { panelHostname, formerPanels }: GatewaySettings.Settings,
  hostname: string | null,
  now: number,
) => [
  ...formerPanels.filter((former) => former.until > now && former.hostname !== hostname),
  ...(panelHostname === null || panelHostname === hostname
    ? []
    : [{ hostname: panelHostname, until: now + SESSION_TTL_MS }]),
];

type Shape = Domains["Service"];

export const makePanelHostname = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;

  const stored = yield* Effect.orDie(readDb.read(GatewaySettings.read));

  const panel = yield* Ref.make(stored.settings.panelHostname);

  const setPanelHostname: Shape["setPanelHostname"] = (principal, input) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      Effect.fn("Domains.setPanelHostname")(function* () {
        const reserved = input.hostname === null ? null : yield* panelHostnameOf(input.hostname);
        const hostname = reserved?.hostname ?? null;
        const { settings } = yield* GatewaySettings.read;
        const asked =
          input.dnsIntegrationId === undefined
            ? settings.panelDnsIntegrationId
            : input.dnsIntegrationId;
        const integration = hostname === null ? null : asked;
        if (hostname !== null && integration !== null) {
          yield* requirePanelIntegration(integration, hostname);
        }
        const now = yield* Clock.currentTimeMillis;
        const revision = yield* GatewaySettings.write(
          {
            ...settings,
            panelHostname: hostname,
            formerPanels: formerPanelsOf(settings, hostname, now),
            panelDnsIntegrationId: integration,
            panelOriginLock: hostname !== null && (input.originLock ?? settings.panelOriginLock),
          },
          now,
        );
        return {
          result: revision,
          events: waitingClaimsGone(reserved?.dropped ?? [], now),
          hotUpdates: [Ref.set(panel, hostname), routeSignal.wake],
        };
      }),
    );

  return { setPanelHostname, panel };
});
