import { Catalog, Gateway, GatewayGroup, Ids, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting, type Outcome } from "../api/Mutations.ts";
import {
  GetNodeIdentity,
  GetOrgDomainVerification,
  GetOrganisation,
  ListIntegrations,
  ListPorts,
} from "../api/sharedQueries.ts";
import { live, tracked } from "../api/tracked.ts";
import {
  CodedProblem,
  codedProblemOf,
  UnitSectionsClient,
  unitSectionsContract,
} from "./unitSectionsApi.ts";

class UnitNetworkApi extends HttpApi.make("alloco")
  .add(GatewayGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class UnitNetworkClient extends Context.Service<
  UnitNetworkClient,
  HttpApiClient.ForApi<typeof UnitNetworkApi>
>()("panel/UnitNetworkClient") {
  static readonly layer = Layer.effect(UnitNetworkClient, HttpApiClient.make(UnitNetworkApi));
}

const contract = { api: UnitNetworkApi, client: UnitNetworkClient, group: "gateway" } as const;

const idsOf = (resources: ReadonlyArray<{ readonly id: string }>) => resources.map(({ id }) => id);

export class ListDomains extends UiHttpApi.QueryService<ListDomains>()("panel/ListDomains", {
  ...contract,
  endpoint: "listDomains",
  ...live,
}) {
  static readonly layerLive = tracked(ListDomains, {
    shape: "list",
    topics: ["domain", "port"],
    ids: ({ domains }, { params }) => [params.unitId, ...idsOf(domains)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListDomains.layer));
}

export class RereadDomains extends Command.Service<RereadDomains>()("panel/RereadDomains", {
  args: { unitId: Ids.UnitId },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = RereadDomains.toLayer(({ unitId }) =>
    ListDomains.invalidate({ params: { unitId } }),
  );
}

const UnitParam = { unitId: Ids.UnitId };

const networkEntries = ({ unitId }: { readonly unitId: Ids.UnitId }) => [
  ListPorts.entry({ params: { unitId } }),
  ListDomains.entry({ params: { unitId } }),
];

export class AddPorts extends Command.Service<AddPorts>()("panel/AddPorts", {
  args: {
    ...UnitParam,
    ports: Schema.NonEmptyArray(Catalog.PortCreate),
    present: Schema.Array(Catalog.UnitPort),
  },
  success: Schema.Void,
  error: CodedProblem,
  invalidates: networkEntries,
}) {
  static readonly layer = AddPorts.toLayer(
    Effect.map(
      UnitSectionsClient,
      ({ catalog }) =>
        ({ unitId, ports, present }) =>
          Effect.forEach(
            ports.filter(
              ({ containerPort, protocol }) =>
                !present.some(
                  (port) => port.containerPort === containerPort && port.protocol === protocol,
                ),
            ),
            (payload) => catalog.addPort({ params: { unitId }, payload }),
            { concurrency: 1, discard: true },
          ).pipe(Effect.mapError(codedProblemOf)),
    ),
  );
  static readonly layerLasting = lasting(AddPorts, ({ ports }) => ({
    done: ports.length === 1 ? "Port added" : "Ports added",
    refused: ports.length === 1 ? "Could not add the port" : "Could not add every port",
  })).pipe(Layer.provide(AddPorts.layer));
}

export class PublishPort extends UiHttpApi.CommandService<PublishPort>()("panel/PublishPort", {
  ...unitSectionsContract,
  group: "catalog",
  endpoint: "updatePort",
  args: { ...UnitParam, portId: Ids.PortId, hostPort: Catalog.PortUpdate.fields.hostPort },
  request: ({ unitId, portId, hostPort }) => ({
    params: { unitId, portId },
    payload: { hostPort },
  }),
  invalidates: networkEntries,
}) {
  static readonly layerLasting = lasting(PublishPort, ({ hostPort }) => ({
    done: hostPort === null ? "Port is private" : `Port published on ${hostPort}`,
    refused: "Could not change the public port",
  })).pipe(Layer.provide(PublishPort.layer));
}

export class RemovePort extends UiHttpApi.CommandService<RemovePort>()("panel/RemovePort", {
  ...unitSectionsContract,
  group: "catalog",
  endpoint: "removePort",
  args: { ...UnitParam, portId: Ids.PortId, label: Schema.String },
  request: ({ unitId, portId }) => ({ params: { unitId, portId } }),
  invalidates: networkEntries,
}) {
  static readonly layerLasting = lasting(RemovePort, ({ label }) => ({
    done: `Port ${label} removed`,
    refused: `Could not remove port ${label}`,
  })).pipe(Layer.provide(RemovePort.layer));
}

export class ClaimDomain extends UiHttpApi.CommandService<ClaimDomain>()("panel/ClaimDomain", {
  ...contract,
  endpoint: "claimDomain",
  args: { ...UnitParam, claim: Gateway.DomainClaim },
  request: ({ unitId, claim }) => ({ params: { unitId }, payload: claim }),
  invalidates: networkEntries,
}) {
  static readonly layerLasting = lasting(ClaimDomain, ({ claim }) => ({
    done: `${claim.hostname} claimed`,
    refused: `Could not claim ${claim.hostname}`,
  })).pipe(Layer.provide(ClaimDomain.layer));
}

const DomainRef = { ...UnitParam, domainId: Ids.DomainClaimId, hostname: Schema.String };

export class UpdateDomain extends UiHttpApi.CommandService<UpdateDomain>()("panel/UpdateDomain", {
  ...contract,
  endpoint: "updateDomain",
  args: { ...DomainRef, update: Gateway.DomainUpdate },
  request: ({ unitId, domainId, update }) => ({ params: { unitId, domainId }, payload: update }),
  invalidates: networkEntries,
}) {
  static readonly layerLasting = lasting(UpdateDomain, ({ hostname }) => ({
    done: `${hostname} saved`,
    refused: `Could not save ${hostname}`,
  })).pipe(Layer.provide(UpdateDomain.layer));
}

export const DomainAction = Schema.Literals(["release", "check", "primary", "verify"]);
export type DomainAction = typeof DomainAction.Type;

const DOMAIN_OUTCOMES = {
  release: (name) => ({ done: `${name} released`, refused: `Could not release ${name}` }),
  check: (name) => ({ done: `${name} checked`, refused: `Could not check ${name}` }),
  primary: (name) => ({
    done: "Primary domain changed",
    refused: `Could not make ${name} the primary domain`,
  }),
  verify: (name) => ({ done: `${name} verified`, refused: `Could not verify ${name}` }),
} as const satisfies Record<DomainAction, (name: string) => Outcome>;

export const domainOutcome = ({
  action,
  hostname,
}: {
  readonly action: DomainAction;
  readonly hostname: string;
}) => DOMAIN_OUTCOMES[action](hostname);

export class RunDomainAction extends Command.Service<RunDomainAction>()("panel/RunDomainAction", {
  args: { ...DomainRef, action: DomainAction },
  success: Schema.Void,
  error: CodedProblem,
  invalidates: networkEntries,
}) {
  static readonly layer = RunDomainAction.toLayer(
    Effect.map(UnitNetworkClient, ({ gateway }) => ({ unitId, domainId, action }) => {
      const params = { unitId, domainId };
      const requests = {
        release: () => Effect.asVoid(gateway.releaseDomain({ params })),
        check: () => Effect.asVoid(gateway.retryDomain({ params })),
        primary: () => Effect.asVoid(gateway.updateDomain({ params, payload: { primary: true } })),
        verify: () => Effect.asVoid(gateway.verifyDomain({ params })),
      };
      return requests[action]().pipe(Effect.mapError(codedProblemOf));
    }),
  );
  static readonly layerLasting = lasting(RunDomainAction, domainOutcome).pipe(
    Layer.provide(RunDomainAction.layer),
  );
}

export const UnitNetworkLive = Layer.mergeAll(
  ListPorts.layerLive,
  ListDomains.layerLive,
  GetOrganisation.layerLive,
  GetNodeIdentity.layerLive,
  ListIntegrations.layerLive,
  GetOrgDomainVerification.layerLive,
  AddPorts.layerLasting,
  PublishPort.layerLasting,
  RemovePort.layerLasting,
  RereadDomains.layer,
  ClaimDomain.layerLasting,
  UpdateDomain.layerLasting,
  RunDomainAction.layerLasting,
).pipe(Layer.provide(UnitNetworkClient.layer));
