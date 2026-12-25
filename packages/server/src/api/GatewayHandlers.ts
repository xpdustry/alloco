import { Api, type Gateway, type Ids, type Principal } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import { Integrations } from "#catalog/IntegrationService.ts";
import { AccessLog, statusFilterOf } from "#domains/AccessLog.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/DomainService.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
import { DiscordDelivery } from "#system/discord/DiscordDelivery.ts";

import { call, snapshot } from "./HandlerContext.ts";
import { type Known, concealed } from "./ProblemMap.ts";
import { extractResourceReferences } from "./RequestResourceReferences.ts";

type Status = Effect.Success<CaddySync["Service"]["status"]>;
type DomainRecord =
  Effect.Success<ReturnType<Domains["Service"]["retry"]>> extends infer D ? D : never;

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

const updateOf = ({ credential, ...rest }: Gateway.IntegrationUpdate) =>
  credential === undefined ? rest : { ...rest, credential: Redacted.make(credential) };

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

    const settingsFor = (principal: Principal) =>
      Effect.map(
        authorizer.read(principal, (viewer) =>
          Effect.andThen(viewer.require("node.settings.update", {}), GatewaySettings.read),
        ),
        ({ value }) => value.settings,
      );
    const statusFor = (principal: Principal) =>
      Effect.zipWith(settingsFor(principal), caddySync.status, (settings, status) =>
        statusOf(status, settings),
      );

    const withStatus =
      (principal: Principal) =>
      (): Effect.Effect<Gateway.GatewayStatus, Effect.Error<ReturnType<typeof statusFor>>> =>
        statusFor(principal);

    const changeDomain = <E extends Known>(
      params: { readonly unitId: Ids.UnitId; readonly domainId: Ids.DomainClaimId },
      change: (principal: Principal) => Effect.Effect<DomainRecord, E>,
    ) => call(change).pipe(concealed(params.domainId));

    return handlers
      .handle("listIntegrations", ({ params }) =>
        snapshot("integrations", integrations.list, params.orgId),
      )
      .handle("createIntegration", ({ params, payload }) =>
        call(integrations.create, params.orgId, {
          ...payload,
          credential: Redacted.make(payload.credential),
        }),
      )
      .handle("updateIntegration", ({ params, payload }) =>
        call(integrations.update, params.orgId, params.integrationId, updateOf(payload)).pipe(
          concealed(params.integrationId),
        ),
      )
      .handle("testIntegration", ({ params }) =>
        call(discord.test, params.orgId, params.integrationId).pipe(
          concealed(params.integrationId),
        ),
      )
      .handle("deleteIntegration", ({ params }) =>
        call(integrations.delete, params.orgId, params.integrationId).pipe(
          concealed(params.integrationId),
        ),
      )
      .handle("readAccessLog", ({ params, query }) =>
        call((principal) =>
          authorizer.read(principal, (viewer) =>
            viewer.require("console.read", { unit: params.unitId }),
          ),
        ).pipe(
          Effect.andThen(
            accessLog.read(params.unitId, {
              since: query.since === undefined ? undefined : DateTime.toEpochMillis(query.since),
              until: query.until === undefined ? undefined : DateTime.toEpochMillis(query.until),
              status: query.status === undefined ? undefined : statusFilterOf(query.status),
              method: query.method,
              host: query.host,
              path: query.path,
              limit: query.limit ?? ACCESS_LOG_PAGE,
              cursor: query.cursor,
            }),
          ),
          Effect.map((page): Gateway.AccessLogPage => ({
            requests: page.requests.map(({ at: answered, ...request }) => ({
              ...request,
              at: DateTime.makeUnsafe(answered),
            })),
            next: page.next,
          })),
          concealed(params.unitId),
        ),
      )
      .handle("listDomains", ({ params }) =>
        call(domains.list, params.unitId).pipe(
          Effect.map(({ cursor, value, routedPortIds }) => ({
            cursor,
            domains: value,
            routedPortIds,
          })),
          concealed(params.unitId),
        ),
      )
      .handle("claimDomain", ({ params, payload }) =>
        call((principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.unitId },
              ...extractResourceReferences("gateway.claimDomain", { body: payload }),
            ]),
            Effect.map(
              domains.claim(principal, params.unitId, payload),
              (claimed) => claimed.domain,
            ),
          ),
        ).pipe(concealed(params.unitId)),
      )
      .handle("updateDomain", ({ params, payload }) =>
        changeDomain(params, (principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.unitId },
              ...extractResourceReferences("gateway.updateDomain", { body: payload }),
            ]),
            domains.update(principal, params.unitId, params.domainId, payload),
          ),
        ),
      )
      .handle("releaseDomain", ({ params }) =>
        call((principal) =>
          domains.release(principal, params.unitId, params.domainId).pipe(Effect.asVoid),
        ).pipe(concealed(params.domainId)),
      )
      .handle("retryDomain", ({ params }) =>
        changeDomain(params, (principal) =>
          domains.retry(principal, params.unitId, params.domainId),
        ),
      )
      .handle("verifyDomain", ({ params }) =>
        changeDomain(params, (principal) =>
          Effect.andThen(
            authorizer.sees(principal, [{ id: params.unitId }]),
            domains.verify(principal, params.unitId, params.domainId),
          ),
        ),
      )
      .handle("getOrgDomainVerification", ({ params }) =>
        call(domains.orgVerification, params.orgId).pipe(Effect.map(({ value }) => value)),
      )
      .handle("setOrgDomainVerification", ({ params, payload }) =>
        call(domains.setOrgVerification, params.orgId, payload),
      )
      .handle("revokeProvenZone", ({ params }) =>
        call(domains.revokeZone, params.orgId, params.zone),
      )
      .handle("getDomainSettings", () =>
        call(domains.settings).pipe(Effect.map(({ value }) => value)),
      )
      .handle("updateDomainSettings", ({ payload }) => call(domains.updateSettings, payload))
      .handle("getGateway", () => call(statusFor))
      .handle("setPanelHostname", ({ payload }) =>
        call((principal) =>
          Effect.flatMap(domains.setPanelHostname(principal, payload), withStatus(principal)),
        ),
      )
      .handle("reconcileGateway", () =>
        call((principal) =>
          // Authorized before the container is touched; startup failures surface through caddySync.resync.
          authorizer.authorize(principal, "gateway.reconcile", {}).pipe(
            Effect.andThen(
              caddyContainer.ensureRunning.pipe(
                Effect.catchTags({
                  GatewayRuntimeFailed: (error) =>
                    Effect.logWarning("gateway container not running", error),
                }),
              ),
            ),
            Effect.andThen(
              Effect.zipWith(caddySync.resync, settingsFor(principal), (status, settings) =>
                statusOf(status, settings),
              ),
            ),
          ),
        ),
      );
  }),
);
