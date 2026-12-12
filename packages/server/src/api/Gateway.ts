import { Api, type Gateway, type Ids, type Principal } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import { Domains } from "#catalog/Domains.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import { CaddySync, stateOf } from "#gateway/CaddySync.ts";
import * as GatewaySettings from "#gateway/Settings.ts";

import { asCaller } from "./Callers.ts";
import { referenced } from "./Named.ts";
import { type Known, concealed, problems } from "./ProblemMap.ts";

type Status = Effect.Success<CaddySync["Service"]["status"]>;
type DomainRecord =
  Effect.Success<ReturnType<Domains["Service"]["retry"]>> extends infer D ? D : never;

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

/**
 * What a sync did, for a caller who may start one but not read the gateway's settings: the state
 * and revisions it left, without the error's text or anything of the panel.
 */
const outcomeOf = (status: Status): Gateway.GatewayStatus => ({
  ...syncOf(status),
  lastError: null,
  panelHostname: null,
  panelDnsIntegrationId: null,
  panelOriginLock: false,
});

const updateOf = ({ credential, ...rest }: Gateway.IntegrationUpdate) =>
  credential === undefined ? rest : { ...rest, credential: Redacted.make(credential) };

export const layer = HttpApiBuilder.group(
  Api,
  "gateway",
  Effect.fn("Gateway.handlers")(function* (handlers) {
    const authorizer = yield* Authorizer;
    const integrations = yield* Integrations;
    const domains = yield* Domains;
    const caddySync = yield* CaddySync;
    const caddyContainer = yield* CaddyContainer;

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
    ) => asCaller((principal) => problems(change(principal)).pipe(concealed(params.domainId)));

    return handlers
      .handle("listIntegrations", ({ params }) =>
        asCaller((principal) =>
          problems(integrations.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, integrations: value })),
          ),
        ),
      )
      .handle("createIntegration", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            integrations.create(principal, params.orgId, {
              ...payload,
              credential: Redacted.make(payload.credential),
            }),
          ),
        ),
      )
      .handle("updateIntegration", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            integrations.update(principal, params.orgId, params.integrationId, updateOf(payload)),
          ).pipe(concealed(params.integrationId)),
        ),
      )
      .handle("deleteIntegration", ({ params }) =>
        asCaller((principal) =>
          problems(integrations.delete(principal, params.orgId, params.integrationId)).pipe(
            concealed(params.integrationId),
          ),
        ),
      )
      .handle("listDomains", ({ params }) =>
        asCaller((principal) =>
          problems(domains.list(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value, routedPortIds }) => ({
              cursor,
              domains: value,
              routedPortIds,
            })),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("claimDomain", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.unitId },
                ...referenced("gateway.claimDomain", { body: payload }),
              ]),
              Effect.map(
                domains.claim(principal, params.unitId, payload),
                (claimed) => claimed.domain,
              ),
            ),
          ).pipe(concealed(params.unitId)),
        ),
      )
      .handle("updateDomain", ({ params, payload }) =>
        changeDomain(params, (principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.unitId },
              ...referenced("gateway.updateDomain", { body: payload }),
            ]),
            domains.update(principal, params.unitId, params.domainId, payload),
          ),
        ),
      )
      .handle("releaseDomain", ({ params }) =>
        asCaller((principal) =>
          problems(
            domains.release(principal, params.unitId, params.domainId).pipe(Effect.asVoid),
          ).pipe(concealed(params.domainId)),
        ),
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
        asCaller((principal) =>
          problems(domains.orgVerification(principal, params.orgId)).pipe(
            Effect.map(({ value }) => value),
          ),
        ),
      )
      .handle("setOrgDomainVerification", ({ params, payload }) =>
        asCaller((principal) =>
          problems(domains.setOrgVerification(principal, params.orgId, payload)),
        ),
      )
      .handle("revokeProvenZone", ({ params }) =>
        asCaller((principal) => problems(domains.revokeZone(principal, params.orgId, params.zone))),
      )
      .handle("getDomainSettings", () =>
        asCaller((principal) =>
          problems(domains.settings(principal)).pipe(Effect.map(({ value }) => value)),
        ),
      )
      .handle("updateDomainSettings", ({ payload }) =>
        asCaller((principal) => problems(domains.updateSettings(principal, payload))),
      )
      .handle("getGateway", () => asCaller((principal) => problems(statusFor(principal))))
      .handle("setPanelHostname", ({ payload }) =>
        asCaller((principal) =>
          problems(
            Effect.flatMap(domains.setPanelHostname(principal, payload), withStatus(principal)),
          ),
        ),
      )
      .handle("reconcileGateway", () =>
        asCaller((principal) =>
          problems(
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
                Effect.zipWith(
                  caddySync.resync,
                  authorizer.read(principal, (viewer) =>
                    Effect.flatMap(
                      viewer.decide({ action: "node.settings.update", targets: {} }),
                      (reads) =>
                        reads.status === "allow"
                          ? Effect.asSome(GatewaySettings.read)
                          : Effect.succeedNone,
                    ),
                  ),
                  (status, { value }) =>
                    Option.match(value, {
                      onNone: () => outcomeOf(status),
                      onSome: ({ settings }) => statusOf(status, settings),
                    }),
                ),
              ),
            ),
          ),
        ),
      );
  }),
);
