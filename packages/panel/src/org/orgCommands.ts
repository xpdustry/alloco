import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { AccountOrgNodeClient, contract } from "../account/shared/accountOrgNodeApi.ts";
import { lasting } from "../api/Mutations.ts";
import { ListOrganisations, ListUnits } from "../api/queries.ts";
import {
  GetOrgDomainVerification,
  GetOrganisation,
  GetOrganisationUsage,
  ListIntegrations,
  ListShares,
  SetRecipePolicy,
} from "../api/sharedQueries.ts";
import { Problem, problemOf } from "../ui/problem.ts";

export class CreateOrganisation extends UiHttpApi.CommandService<CreateOrganisation>()(
  "panel/CreateOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "createOrganisation",
    invalidates: () => [ListOrganisations],
  },
) {
  static readonly layerLasting = lasting(CreateOrganisation, () => ({
    done: "Organisation created",
    refused: "Could not create the organisation",
  })).pipe(Layer.provide(CreateOrganisation.layer));
}

export class RenameOrganisation extends UiHttpApi.CommandService<RenameOrganisation>()(
  "panel/RenameOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "updateOrganisation",
    invalidates: ({ params }) => [GetOrganisation.entry({ params }), ListOrganisations],
  },
) {
  static readonly layerLasting = lasting(RenameOrganisation, () => ({
    done: "Organisation renamed",
    refused: "Could not rename the organisation",
  })).pipe(Layer.provide(RenameOrganisation.layer));
}

export class DeleteOrganisation extends UiHttpApi.CommandService<DeleteOrganisation>()(
  "panel/DeleteOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "deleteOrganisation",
    invalidates: () => [ListOrganisations],
  },
) {
  static readonly layerLasting = lasting(DeleteOrganisation, () => ({
    done: "Organisation deleted",
    refused: "Could not delete the organisation",
  })).pipe(Layer.provide(DeleteOrganisation.layer));
}

const FailedStop = Schema.Struct({ unitId: Ids.UnitId, reason: Schema.String });

export const BudgetNotSaved = Schema.Struct({
  ...Problem.fields,
  failedStops: Schema.Array(FailedStop),
});
type BudgetNotSaved = typeof BudgetNotSaved.Type;

const notSaved = (
  problem: Problem,
  failedStops: BudgetNotSaved["failedStops"] = [],
): BudgetNotSaved => ({ ...problem, failedStops });

export class FitBudget extends Command.Service<FitBudget>()("panel/FitBudget", {
  args: {
    orgId: Ids.OrgId,
    budget: Access.Budget,
    revision: Access.Organisation.fields.revision,
    stop: Schema.Array(Ids.UnitId),
  },
  success: Schema.Void,
  error: BudgetNotSaved,
  invalidates: ({ orgId }) => [
    GetOrganisation.entry({ params: { orgId } }),
    ListOrganisations,
    GetOrganisationUsage.entry({ params: { orgId } }),
    ListUnits,
  ],
}) {
  static readonly layer = FitBudget.toLayer(
    Effect.map(AccountOrgNodeClient, ({ access, runtime }) =>
      Effect.fnUntraced(function* ({ orgId, budget, revision, stop }) {
        const [, failedStops] = yield* Effect.partition(
          stop,
          (unitId) =>
            runtime
              .stopUnit({ params: { unitId } })
              .pipe(Effect.mapError((error) => ({ unitId, reason: problemOf(error).title }))),
          { concurrency: "unbounded" },
        );
        if (Arr.isReadonlyArrayNonEmpty(failedStops))
          return yield* Effect.fail(
            notSaved(
              {
                title:
                  failedStops.length === 1
                    ? "One server did not stop, so the budget is not saved."
                    : `${failedStops.length} servers did not stop, so the budget is not saved.`,
                detail: null,
                requestId: null,
                status: null,
              },
              failedStops,
            ),
          );
        yield* access
          .setBudget({ params: { orgId }, payload: { ...budget, revision } })
          .pipe(Effect.mapError((error) => notSaved(problemOf(error))));
      }),
    ),
  );
  static readonly layerLasting = lasting(FitBudget, () => ({
    done: "Budget saved",
    refused: "Could not save the budget",
  })).pipe(Layer.provide(FitBudget.layer));
}

export class AddPortRange extends UiHttpApi.CommandService<AddPortRange>()("panel/AddPortRange", {
  ...contract,
  group: "access",
  endpoint: "addPortRange",
  invalidates: ({ params }) => [GetOrganisation.entry({ params }), ListOrganisations],
}) {
  static readonly layerLasting = lasting(AddPortRange, () => ({
    done: "Ports added",
    refused: "Could not add the ports",
  })).pipe(Layer.provide(AddPortRange.layer));
}

export class ReleasePortRange extends UiHttpApi.CommandService<ReleasePortRange>()(
  "panel/ReleasePortRange",
  {
    ...contract,
    group: "access",
    endpoint: "releasePortRange",
    invalidates: ({ params: { orgId } }) => [
      GetOrganisation.entry({ params: { orgId } }),
      ListOrganisations,
    ],
  },
) {
  static readonly layerLasting = lasting(ReleasePortRange, () => ({
    done: "Ports released",
    refused: "Could not release the ports",
  })).pipe(Layer.provide(ReleasePortRange.layer));
}

export class SetPortRanges extends UiHttpApi.CommandService<SetPortRanges>()(
  "panel/SetPortRanges",
  {
    ...contract,
    group: "access",
    endpoint: "setPortRanges",
    invalidates: ({ params }) => [GetOrganisation.entry({ params }), ListOrganisations],
  },
) {
  static readonly layerLasting = lasting(SetPortRanges, () => ({
    done: "Port ranges saved",
    refused: "Could not save the port ranges",
  })).pipe(Layer.provide(SetPortRanges.layer));
}

export class CreateShare extends UiHttpApi.CommandService<CreateShare>()("panel/CreateShare", {
  ...contract,
  group: "access",
  endpoint: "createShare",
  invalidates: () => [ListShares],
}) {
  static readonly layerLasting = lasting(CreateShare, () => ({
    done: "Server shared",
    refused: "Could not share the server",
  })).pipe(Layer.provide(CreateShare.layer));
}

export class RevokeShare extends UiHttpApi.CommandService<RevokeShare>()("panel/RevokeShare", {
  ...contract,
  group: "access",
  endpoint: "revokeShare",
  invalidates: () => [ListShares],
}) {
  static readonly layerLasting = lasting(RevokeShare, () => ({
    done: "Share revoked",
    refused: "Could not revoke the share",
  })).pipe(Layer.provide(RevokeShare.layer));
}

export class CreateIntegration extends UiHttpApi.CommandService<CreateIntegration>()(
  "panel/CreateIntegration",
  {
    ...contract,
    group: "gateway",
    endpoint: "createIntegration",
    invalidates: ({ params: { orgId } }) => [ListIntegrations.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(CreateIntegration, () => ({
    done: "Integration added",
    refused: "Could not add the integration",
  })).pipe(Layer.provide(CreateIntegration.layer));
}

export class UpdateIntegration extends UiHttpApi.CommandService<UpdateIntegration>()(
  "panel/UpdateIntegration",
  {
    ...contract,
    group: "gateway",
    endpoint: "updateIntegration",
    invalidates: ({ params: { orgId } }) => [ListIntegrations.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(UpdateIntegration, () => ({
    done: "Integration saved",
    refused: "Could not save the integration",
  })).pipe(Layer.provide(UpdateIntegration.layer));
}

export class TestIntegration extends UiHttpApi.CommandService<TestIntegration>()(
  "panel/TestIntegration",
  {
    ...contract,
    group: "gateway",
    endpoint: "testIntegration",
    invalidates: ({ params: { orgId } }) => [ListIntegrations.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(TestIntegration, () => ({
    refused: "The integration test failed",
  })).pipe(Layer.provide(TestIntegration.layer));
}

export class DeleteIntegration extends UiHttpApi.CommandService<DeleteIntegration>()(
  "panel/DeleteIntegration",
  {
    ...contract,
    group: "gateway",
    endpoint: "deleteIntegration",
    invalidates: ({ params: { orgId } }) => [ListIntegrations.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(DeleteIntegration, () => ({
    done: "Integration deleted",
    refused: "Could not delete the integration",
  })).pipe(Layer.provide(DeleteIntegration.layer));
}

export class SetOrgDomainVerification extends UiHttpApi.CommandService<SetOrgDomainVerification>()(
  "panel/SetOrgDomainVerification",
  {
    ...contract,
    group: "gateway",
    endpoint: "setOrgDomainVerification",
    invalidates: ({ params: { orgId } }) => [GetOrgDomainVerification.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(SetOrgDomainVerification, () => ({
    done: "Approved domains saved",
    refused: "Could not save the approved domains",
  })).pipe(Layer.provide(SetOrgDomainVerification.layer));
}

export class RevokeProvenZone extends UiHttpApi.CommandService<RevokeProvenZone>()(
  "panel/RevokeProvenZone",
  {
    ...contract,
    group: "gateway",
    endpoint: "revokeProvenZone",
    invalidates: ({ params: { orgId } }) => [GetOrgDomainVerification.entry({ params: { orgId } })],
  },
) {
  static readonly layerLasting = lasting(RevokeProvenZone, () => ({
    done: "Zone revoked",
    refused: "Could not revoke the zone",
  })).pipe(Layer.provide(RevokeProvenZone.layer));
}

export const OrgCommandsLive = Layer.mergeAll(
  CreateOrganisation.layerLasting,
  RenameOrganisation.layerLasting,
  DeleteOrganisation.layerLasting,
  FitBudget.layerLasting,
  SetRecipePolicy.layerLasting,
  AddPortRange.layerLasting,
  ReleasePortRange.layerLasting,
  SetPortRanges.layerLasting,
  CreateShare.layerLasting,
  RevokeShare.layerLasting,
  CreateIntegration.layerLasting,
  UpdateIntegration.layerLasting,
  TestIntegration.layerLasting,
  DeleteIntegration.layerLasting,
  SetOrgDomainVerification.layerLasting,
  RevokeProvenZone.layerLasting,
);
