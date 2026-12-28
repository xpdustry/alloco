import { Access, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { AccountOrgNodeClient, contract } from "../access/accountOrgNodeApi.ts";
import { lastingLayer } from "../api/apiBundle.ts";
import { ListUnits } from "../api/queries.ts";
import { GetMe } from "../api/session.ts";
import {
  GetOrgDomainVerification,
  GetOrganisation,
  GetOrganisationUsage,
  ListIntegrations,
  ListShares,
  SetRecipePolicy,
} from "../api/sharedQueries.ts";
import { CodedProblem, codedProblemOf, problemOf } from "../ui/problem.ts";

export class CreateOrganisation extends UiHttpApi.CommandService<CreateOrganisation>()(
  "panel/CreateOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "createOrganisation",
    invalidates: () => [GetMe],
  },
) {
  static readonly layerLasting = lastingLayer(CreateOrganisation, CreateOrganisation.layer, () => ({
    done: "Organisation created",
    refused: "Could not create the organisation",
  }));
}

export class RenameOrganisation extends UiHttpApi.CommandService<RenameOrganisation>()(
  "panel/RenameOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "updateOrganisation",
    invalidates: ({ params }) => [GetOrganisation.entry({ params }), GetMe],
  },
) {
  static readonly layerLasting = lastingLayer(RenameOrganisation, RenameOrganisation.layer, () => ({
    done: "Organisation renamed",
    refused: "Could not rename the organisation",
  }));
}

export class DeleteOrganisation extends UiHttpApi.CommandService<DeleteOrganisation>()(
  "panel/DeleteOrganisation",
  {
    ...contract,
    group: "access",
    endpoint: "deleteOrganisation",
    invalidates: () => [GetMe],
  },
) {
  static readonly layerLasting = lastingLayer(DeleteOrganisation, DeleteOrganisation.layer, () => ({
    done: "Organisation deleted",
    refused: "Could not delete the organisation",
  }));
}

const FailedStop = Schema.Struct({ unitId: Ids.UnitId, reason: Schema.String });

export const BudgetNotSaved = Schema.Struct({
  ...CodedProblem.fields,
  failedStops: Schema.Array(FailedStop),
});
type BudgetNotSaved = typeof BudgetNotSaved.Type;

const notSaved = (
  problem: CodedProblem,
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
    GetMe,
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
                code: null,
              },
              failedStops,
            ),
          );
        yield* access
          .setBudget({ params: { orgId }, payload: { ...budget, revision } })
          .pipe(Effect.mapError((error) => notSaved(codedProblemOf(error))));
      }),
    ),
  );
  static readonly layerLasting = lastingLayer(FitBudget, FitBudget.layer, () => ({
    done: "Budget saved",
    refused: "Could not save the budget",
  }));
}

export class AddPortRange extends UiHttpApi.CommandService<AddPortRange>()("panel/AddPortRange", {
  ...contract,
  group: "access",
  endpoint: "addPortRange",
  invalidates: ({ params }) => [GetOrganisation.entry({ params }), GetMe],
}) {
  static readonly layerLasting = lastingLayer(AddPortRange, AddPortRange.layer, () => ({
    done: "Ports added",
    refused: "Could not add the ports",
  }));
}

export class ReleasePortRange extends UiHttpApi.CommandService<ReleasePortRange>()(
  "panel/ReleasePortRange",
  {
    ...contract,
    group: "access",
    endpoint: "releasePortRange",
    invalidates: ({ params: { orgId } }) => [GetOrganisation.entry({ params: { orgId } }), GetMe],
  },
) {
  static readonly layerLasting = lastingLayer(ReleasePortRange, ReleasePortRange.layer, () => ({
    done: "Ports released",
    refused: "Could not release the ports",
  }));
}

export class SetPortRanges extends UiHttpApi.CommandService<SetPortRanges>()(
  "panel/SetPortRanges",
  {
    ...contract,
    group: "access",
    endpoint: "setPortRanges",
    invalidates: ({ params }) => [GetOrganisation.entry({ params }), GetMe],
  },
) {
  static readonly layerLasting = lastingLayer(SetPortRanges, SetPortRanges.layer, () => ({
    done: "Port ranges saved",
    refused: "Could not save the port ranges",
  }));
}

export class CreateShare extends UiHttpApi.CommandService<CreateShare>()("panel/CreateShare", {
  ...contract,
  group: "access",
  endpoint: "createShare",
  invalidates: () => [ListShares],
}) {
  static readonly layerLasting = lastingLayer(CreateShare, CreateShare.layer, () => ({
    done: "Server shared",
    refused: "Could not share the server",
  }));
}

export class RevokeShare extends UiHttpApi.CommandService<RevokeShare>()("panel/RevokeShare", {
  ...contract,
  group: "access",
  endpoint: "revokeShare",
  invalidates: () => [ListShares],
}) {
  static readonly layerLasting = lastingLayer(RevokeShare, RevokeShare.layer, () => ({
    done: "Share revoked",
    refused: "Could not revoke the share",
  }));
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
  static readonly layerLasting = lastingLayer(CreateIntegration, CreateIntegration.layer, () => ({
    done: "Integration added",
    refused: "Could not add the integration",
  }));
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
  static readonly layerLasting = lastingLayer(UpdateIntegration, UpdateIntegration.layer, () => ({
    done: "Integration saved",
    refused: "Could not save the integration",
  }));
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
  static readonly layerLasting = lastingLayer(TestIntegration, TestIntegration.layer, () => ({
    refused: "The integration test failed",
  }));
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
  static readonly layerLasting = lastingLayer(DeleteIntegration, DeleteIntegration.layer, () => ({
    done: "Integration deleted",
    refused: "Could not delete the integration",
  }));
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
  static readonly layerLasting = lastingLayer(
    SetOrgDomainVerification,
    SetOrgDomainVerification.layer,
    () => ({
      done: "Approved domains saved",
      refused: "Could not save the approved domains",
    }),
  );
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
  static readonly layerLasting = lastingLayer(RevokeProvenZone, RevokeProvenZone.layer, () => ({
    done: "Zone revoked",
    refused: "Could not revoke the zone",
  }));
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
