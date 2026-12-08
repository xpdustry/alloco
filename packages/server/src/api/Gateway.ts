import { Api, type Gateway, type Ids, type Principal } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Redacted from "effect/Redacted";

import { Authorizer } from "#access/Authorizer.ts";
import type { ApprovalRequired } from "#access/Errors.ts";
import { Domains } from "#catalog/Domains.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import { CaddySync, stateOf } from "#gateway/CaddySync.ts";
import * as GatewaySettings from "#gateway/Settings.ts";

import { asCaller, approved } from "./Callers.ts";
import { referenced } from "./Named.ts";
import { type Known, concealed, problems, settled } from "./ProblemMap.ts";

type Status = Effect.Success<CaddySync["Service"]["status"]>;
type DomainRecord =
  Effect.Success<ReturnType<Domains["Service"]["retry"]>> extends infer D ? D : never;

const at = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

export const statusOf = (
  status: Status,
  settings: GatewaySettings.Settings,
): Gateway.GatewayStatus => ({
  state: stateOf(status),
  desiredRevision: status.desiredRevision,
  appliedRevision: status.appliedRevision,
  appliedHash: status.appliedHash,
  checkedAt: at(status.checkedAt),
  lastAppliedAt: at(status.lastAppliedAt),
  lastError:
    status.lastError === null
      ? null
      : { ...status.lastError, at: DateTime.makeUnsafe(status.lastError.at) },
  failures: status.failures,
  unreachableSince: at(status.unreachableSince),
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

    const changeDomain = <E extends Known | ApprovalRequired>(
      params: { readonly unitId: Ids.UnitId; readonly domainId: Ids.DomainClaimId },
      change: (principal: Principal) => Effect.Effect<DomainRecord, E>,
    ) => asCaller((principal) => settled(change(principal)).pipe(concealed(params.domainId)));

    return handlers
      .handle("listIntegrations", ({ params }) =>
        asCaller((principal) =>
          problems(integrations.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, integrations: value })),
          ),
        ),
      )
      .handle("createIntegration", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            integrations.create(
              principal,
              params.orgId,
              { ...payload, credential: Redacted.make(payload.credential) },
              approved(headers),
            ),
          ),
        ),
      )
      .handle("updateIntegration", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            integrations.update(
              principal,
              params.orgId,
              params.integrationId,
              updateOf(payload),
              approved(headers),
            ),
          ).pipe(concealed(params.integrationId)),
        ),
      )
      .handle("deleteIntegration", ({ headers, params }) =>
        asCaller((principal) =>
          settled(
            integrations.delete(principal, params.orgId, params.integrationId, approved(headers)),
          ).pipe(concealed(params.integrationId)),
        ),
      )
      .handle("listDomains", ({ params }) =>
        asCaller((principal) =>
          problems(domains.list(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, domains: value })),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("claimDomain", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.unitId },
                ...referenced("gateway.claimDomain", { body: payload }),
              ]),
              Effect.map(
                domains.claim(principal, params.unitId, payload, approved(headers)),
                (claimed) => claimed.domain,
              ),
            ),
          ).pipe(concealed(params.unitId)),
        ),
      )
      .handle("updateDomain", ({ headers, params, payload }) =>
        changeDomain(params, (principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.unitId },
              ...referenced("gateway.updateDomain", { body: payload }),
            ]),
            domains.update(principal, params.unitId, params.domainId, payload, approved(headers)),
          ),
        ),
      )
      .handle("releaseDomain", ({ headers, params }) =>
        asCaller((principal) =>
          settled(
            domains
              .release(principal, params.unitId, params.domainId, approved(headers))
              .pipe(Effect.asVoid),
          ).pipe(concealed(params.domainId)),
        ),
      )
      .handle("retryDomain", ({ headers, params }) =>
        changeDomain(params, (principal) =>
          domains.retry(principal, params.unitId, params.domainId, approved(headers)),
        ),
      )
      .handle("getGateway", () => asCaller((principal) => problems(statusFor(principal))))
      .handle("setPanelHostname", ({ headers, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.flatMap(
              domains.setPanelHostname(principal, payload, approved(headers)),
              withStatus(principal),
            ),
          ),
        ),
      )
      .handle("reconcileGateway", () =>
        asCaller((principal) =>
          // Check authorization via settingsFor first before starting the container; startup failures surface through caddySync.resync.
          problems(
            Effect.zipWith(
              settingsFor(principal),
              caddyContainer.ensureRunning.pipe(
                Effect.catchTags({
                  GatewayRuntimeFailed: (error) =>
                    Effect.logWarning("gateway container not running", error),
                }),
                Effect.andThen(caddySync.resync),
              ),
              (settings, status) => statusOf(status, settings),
            ),
          ),
        ),
      );
  }),
);
