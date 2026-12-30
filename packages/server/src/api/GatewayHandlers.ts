import { Api, type Gateway, type Principal } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { AccessLog, statusFilterOf } from "#domains/AccessLog.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/Domains.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
import { DiscordDelivery } from "#system/discord/DiscordDelivery.ts";

import { as, by, valueOf } from "./HandlerContext.ts";

type Status = Effect.Success<CaddySync["Service"]["status"]>;

const ACCESS_LOG_PAGE = 100;

const at = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

const syncOf = (status: Status) => ({
  state: stateOf(status),
  desiredRevision: status.desiredRevision,
  appliedRevision: status.appliedRevision,
  appliedHash: status.appliedHash,
  checkedAt: at(status.checkedAt),
  lastAppliedAt: at(status.lastAppliedAt),
  failures: status.failures,
  unreachableSince: at(status.unreachableSince),
});

export const statusOf = (
  status: Status,
  settings: GatewaySettings.Settings,
): Gateway.GatewayStatus => ({
  ...syncOf(status),
  lastError:
    status.lastError === null
      ? null
      : { ...status.lastError, at: DateTime.makeUnsafe(status.lastError.at) },
  panelHostname: settings.panelHostname,
  panelDnsIntegrationId: settings.panelDnsIntegrationId,
  panelOriginLock: settings.panelOriginLock,
});

const millis = (time: DateTime.Utc | undefined) =>
  time === undefined ? undefined : DateTime.toEpochMillis(time);

export const layer = HttpApiBuilder.group(
  Api,
  "gateway",
  Effect.fn("Gateway.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const integrations = yield* Integrations;
    const discord = yield* DiscordDelivery;
    const domains = yield* Domains;
    const caddySync = yield* CaddySync;
    const caddyContainer = yield* CaddyContainer;
    const accessLog = yield* AccessLog;

    const settings = (who: Principal) =>
      Effect.map(
        authorizer.read(who, (viewer) =>
          Effect.andThen(viewer.require("node.settings.update", {}), GatewaySettings.read),
        ),
        ({ value }) => value.settings,
      );
    const status = (who: Principal) =>
      Effect.zipWith(settings(who), caddySync.status, (saved, now) => statusOf(now, saved));

    return handlers.handleAll({
      listIntegrations: by((who, { params }) =>
        integrations.list(who, params.orgId).pipe(as("integrations")),
      ),
      getIntegrations: by((who, { query }) =>
        integrations.listOf(who, query.orgIds).pipe(as("organisations")),
      ),
      createIntegration: by((who, { params, payload: { credential, ...rest } }) =>
        integrations.create(who, params.orgId, { ...rest, credential: Redacted.make(credential) }),
      ),
      updateIntegration: by((who, { params, payload: { credential, ...rest } }) =>
        integrations.update(who, params.orgId, params.integrationId, {
          ...rest,
          ...(credential === undefined ? {} : { credential: Redacted.make(credential) }),
        }),
      ),
      testIntegration: by((who, { params }) =>
        discord.test(who, params.orgId, params.integrationId),
      ),
      deleteIntegration: by((who, { params }) =>
        integrations.delete(who, params.orgId, params.integrationId),
      ),
      readAccessLog: by((who, { params: { unitId: unit }, query }) =>
        Effect.gen(function* () {
          yield* authorizer.read(who, (viewer) => viewer.require("console.read", { unit }));
          const { requests, next } = yield* accessLog.read(unit, {
            ...query,
            since: millis(query.since),
            until: millis(query.until),
            status: query.status === undefined ? undefined : statusFilterOf(query.status),
            limit: query.limit ?? ACCESS_LOG_PAGE,
          });
          return {
            requests: requests.map((sent) => ({ ...sent, at: DateTime.makeUnsafe(sent.at) })),
            next,
          };
        }),
      ),
      listDomains: by((who, { params }) =>
        Effect.map(domains.list(who, params.unitId), ({ cursor, value, routedPortIds }) => ({
          cursor,
          domains: value,
          routedPortIds,
        })),
      ),
      listProjectDomains: by((who, { params }) =>
        Effect.map(domains.listIn(who, params.projectId), ({ cursor, value }) => ({
          cursor,
          domains: value,
        })),
      ),
      claimDomain: by((who, { params, payload }) =>
        Effect.map(domains.claim(who, params.unitId, payload), ({ domain }) => domain),
      ),
      updateDomain: by((who, { params, payload }) =>
        domains.update(who, params.unitId, params.domainId, payload),
      ),
      releaseDomain: by((who, { params }) =>
        Effect.asVoid(domains.release(who, params.unitId, params.domainId)),
      ),
      retryDomain: by((who, { params }) => domains.retry(who, params.unitId, params.domainId)),
      verifyDomain: by((who, { params }) => domains.verify(who, params.unitId, params.domainId)),
      getOrgDomainVerification: by((who, { params }) =>
        valueOf(domains.orgVerification(who, params.orgId)),
      ),
      setOrgDomainVerification: by((who, { params, payload }) =>
        domains.setOrgVerification(who, params.orgId, payload),
      ),
      revokeProvenZone: by((who, { params }) => domains.revokeZone(who, params.orgId, params.zone)),
      getDomainSettings: by((who) => valueOf(domains.settings(who))),
      updateDomainSettings: by((who, { payload }) => domains.updateSettings(who, payload)),
      getGateway: by(status),
      setPanelHostname: by((who, { payload }) =>
        Effect.andThen(domains.setPanelHostname(who, payload), status(who)),
      ),
      // Weighed before the container is touched. What keeps it from starting shows in the status.
      reconcileGateway: by((who) =>
        authorizer.authorize(who, "gateway.reconcile", {}).pipe(
          Effect.andThen(
            Effect.catchTags(caddyContainer.ensureRunning, {
              GatewayRuntimeFailed: (error) =>
                Effect.logWarning("gateway container not running", error),
            }),
          ),
          Effect.andThen(caddySync.reconcileNow),
          Effect.zipWith(settings(who), statusOf),
        ),
      ),
    });
  }),
);
