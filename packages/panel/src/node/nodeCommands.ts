import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import {
  AccountOrgNodeClient,
  contract,
  GetBuildSettings,
  GetDockerHubCredential,
  GetDomainSettings,
  GetGateway,
  GetMasterKey,
  GetNodeHealth,
  GetNodeSettings,
  GetNodeStatus,
  GetOffsiteBackups,
  GetStartSettings,
  GetSystem,
  GetSystemUpdate,
  ListPeople,
  ListSystemBackups,
} from "../account/shared/accountOrgNodeApi.ts";
import { GetNotifications, ListAlerts } from "../alerts/alertsApi.ts";
import { lasting } from "../api/Mutations.ts";
import { GetMe } from "../api/session.ts";
import { GetNodeIdentity } from "../api/sharedQueries.ts";
import { changeEyes } from "../api/viewAs.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Problem, problemOf } from "../ui/problem.ts";

export class CreatePerson extends UiHttpApi.CommandService<CreatePerson>()("panel/CreatePerson", {
  ...contract,
  group: "system",
  endpoint: "createPerson",
  invalidates: () => [ListPeople],
}) {
  static readonly layerLasting = lasting(CreatePerson, () => ({
    done: "Person created",
    refused: "Could not create the person",
  })).pipe(Layer.provide(CreatePerson.layer));
}

export class UpdatePerson extends UiHttpApi.CommandService<UpdatePerson>()("panel/UpdatePerson", {
  ...contract,
  group: "system",
  endpoint: "updatePerson",
  invalidates: () => [ListPeople, GetMe],
}) {
  static readonly layerLasting = lasting(UpdatePerson, () => ({
    done: "Person updated",
    refused: "Could not update the person",
  })).pipe(Layer.provide(UpdatePerson.layer));
}

export class ResetPassword extends UiHttpApi.CommandService<ResetPassword>()(
  "panel/ResetPassword",
  {
    ...contract,
    group: "system",
    endpoint: "resetPassword",
    invalidates: () => [ListPeople],
  },
) {
  static readonly layerLasting = lasting(ResetPassword, () => ({
    done: "Password reset",
    refused: "Could not reset the password",
  })).pipe(Layer.provide(ResetPassword.layer));
}

export class RevokePersonSessions extends UiHttpApi.CommandService<RevokePersonSessions>()(
  "panel/RevokePersonSessions",
  {
    ...contract,
    group: "system",
    endpoint: "revokePersonSessions",
    invalidates: () => [ListPeople],
  },
) {
  static readonly layerLasting = lasting(RevokePersonSessions, () => ({
    done: "Signed out of all sessions",
    refused: "Could not sign the person out",
  })).pipe(Layer.provide(RevokePersonSessions.layer));
}

export class UpdateNodeSettings extends UiHttpApi.CommandService<UpdateNodeSettings>()(
  "panel/UpdateNodeSettings",
  {
    ...contract,
    group: "system",
    endpoint: "updateNodeSettings",
    invalidates: ({ payload }) => [
      GetNodeSettings,
      ...(payload.nodeName === undefined ? [] : [GetNodeIdentity]),
      ...(payload.systemBackupS3 === undefined && payload.keepSystemBackups === undefined
        ? []
        : [GetOffsiteBackups]),
    ],
  },
) {
  static readonly layerLasting = lasting(UpdateNodeSettings, () => ({
    done: "Node settings saved",
    refused: "Could not save the node settings",
  })).pipe(Layer.provide(UpdateNodeSettings.layer));
}

export class UpdateBuildSettings extends UiHttpApi.CommandService<UpdateBuildSettings>()(
  "panel/UpdateBuildSettings",
  {
    ...contract,
    group: "system",
    endpoint: "updateBuildSettings",
    invalidates: () => [GetBuildSettings],
  },
) {
  static readonly layerLasting = lasting(UpdateBuildSettings, () => ({
    done: "Build settings saved",
    refused: "Could not save the build settings",
  })).pipe(Layer.provide(UpdateBuildSettings.layer));
}

export class ClearBuildCache extends UiHttpApi.CommandService<ClearBuildCache>()(
  "panel/ClearBuildCache",
  { ...contract, group: "system", endpoint: "clearBuildCache", invalidates: () => [] },
) {
  static readonly layerLasting = lasting(ClearBuildCache, () => ({
    refused: "Could not clear the build cache",
  })).pipe(Layer.provide(ClearBuildCache.layer));
}

export class UpdateStartSettings extends UiHttpApi.CommandService<UpdateStartSettings>()(
  "panel/UpdateStartSettings",
  {
    ...contract,
    group: "system",
    endpoint: "updateStartSettings",
    invalidates: () => [GetStartSettings],
  },
) {
  static readonly layerLasting = lasting(UpdateStartSettings, () => ({
    done: "Start settings saved",
    refused: "Could not save the start settings",
  })).pipe(Layer.provide(UpdateStartSettings.layer));
}

export class UpdateDockerHubCredential extends UiHttpApi.CommandService<UpdateDockerHubCredential>()(
  "panel/UpdateDockerHubCredential",
  {
    ...contract,
    group: "system",
    endpoint: "updateDockerHubCredential",
    invalidates: () => [GetDockerHubCredential],
  },
) {
  static readonly layerLasting = lasting(UpdateDockerHubCredential, () => ({
    done: "Docker Hub credential saved",
    refused: "Could not save the Docker Hub credential",
  })).pipe(Layer.provide(UpdateDockerHubCredential.layer));
}

export class CreateSystemBackup extends UiHttpApi.CommandService<CreateSystemBackup>()(
  "panel/CreateSystemBackup",
  {
    ...contract,
    group: "system",
    endpoint: "createSystemBackup",
    invalidates: () => [ListSystemBackups, GetSystem],
  },
) {
  static readonly layerLasting = lasting(CreateSystemBackup, () => ({
    done: "Backup created",
    refused: "Could not create the backup",
  })).pipe(Layer.provide(CreateSystemBackup.layer));
}

export class DeleteSystemBackup extends UiHttpApi.CommandService<DeleteSystemBackup>()(
  "panel/DeleteSystemBackup",
  {
    ...contract,
    group: "system",
    endpoint: "deleteSystemBackup",
    invalidates: () => [ListSystemBackups, GetSystem],
  },
) {
  static readonly layerLasting = lasting(DeleteSystemBackup, () => ({
    done: "Backup deleted",
    refused: "Could not delete the backup",
  })).pipe(Layer.provide(DeleteSystemBackup.layer));
}

export class TestOffsiteBackups extends UiHttpApi.CommandService<TestOffsiteBackups>()(
  "panel/TestOffsiteBackups",
  {
    ...contract,
    group: "system",
    endpoint: "testOffsiteBackups",
    invalidates: () => [GetOffsiteBackups],
  },
) {}

export class ExportMasterKey extends UiHttpApi.CommandService<ExportMasterKey>()(
  "panel/ExportMasterKey",
  { ...contract, group: "system", endpoint: "exportMasterKey", invalidates: () => [] },
) {}

export class ConfirmMasterKey extends UiHttpApi.CommandService<ConfirmMasterKey>()(
  "panel/ConfirmMasterKey",
  {
    ...contract,
    group: "system",
    endpoint: "confirmMasterKey",
    invalidates: () => [GetMasterKey, GetNodeHealth, GetNotifications, ListAlerts],
  },
) {
  static readonly layerLasting = lasting(ConfirmMasterKey, () => ({
    done: "Master key marked as saved",
    refused: "Could not confirm the saved key",
  })).pipe(Layer.provide(ConfirmMasterKey.layer));
}

export const MasterKeyCommandsLive = Layer.mergeAll(
  ExportMasterKey.layer,
  ConfirmMasterKey.layerLasting,
);

export class CheckSystemUpdate extends UiHttpApi.CommandService<CheckSystemUpdate>()(
  "panel/CheckSystemUpdate",
  {
    ...contract,
    group: "system",
    endpoint: "checkSystemUpdate",
    invalidates: () => [GetSystemUpdate, GetNodeIdentity],
  },
) {
  static readonly layerLasting = lasting(CheckSystemUpdate, () => ({
    refused: "Could not check for updates",
  })).pipe(Layer.provide(CheckSystemUpdate.layer));
}

export class StartSystemUpdate extends UiHttpApi.CommandService<StartSystemUpdate>()(
  "panel/StartSystemUpdate",
  {
    ...contract,
    group: "system",
    endpoint: "startSystemUpdate",
    invalidates: () => [GetSystemUpdate, GetNodeIdentity],
  },
) {
  static readonly layerLasting = lasting(StartSystemUpdate, () => ({
    done: "Update started",
    refused: "Could not start the update",
  })).pipe(Layer.provide(StartSystemUpdate.layer));
}

export class RestartNode extends UiHttpApi.CommandService<RestartNode>()("panel/RestartNode", {
  ...contract,
  group: "system",
  endpoint: "restartSystem",
  invalidates: () => [GetSystemUpdate, GetNodeSettings, GetNodeIdentity],
}) {
  static readonly layerLasting = lasting(RestartNode, () => ({
    done: "Restart started",
    refused: "Could not restart Alloco",
  })).pipe(Layer.provide(RestartNode.layer));
}

export class UpdateDomainSettings extends UiHttpApi.CommandService<UpdateDomainSettings>()(
  "panel/UpdateDomainSettings",
  {
    ...contract,
    group: "gateway",
    endpoint: "updateDomainSettings",
    invalidates: () => [GetDomainSettings],
  },
) {
  static readonly layerLasting = lasting(UpdateDomainSettings, () => ({
    done: "DNS resolvers saved",
    refused: "Could not save the DNS resolvers",
  })).pipe(Layer.provide(UpdateDomainSettings.layer));
}

export class SetPanelHostname extends UiHttpApi.CommandService<SetPanelHostname>()(
  "panel/SetPanelHostname",
  {
    ...contract,
    group: "gateway",
    endpoint: "setPanelHostname",
    invalidates: () => [GetGateway, GetNodeHealth],
  },
) {
  static readonly layerLasting = lasting(SetPanelHostname, () => ({
    done: "Panel hostname saved",
    refused: "Could not save the panel hostname",
  })).pipe(Layer.provide(SetPanelHostname.layer));
}

export class ReconcileGateway extends UiHttpApi.CommandService<ReconcileGateway>()(
  "panel/ReconcileGateway",
  {
    ...contract,
    group: "gateway",
    endpoint: "reconcileGateway",
    invalidates: () => [GetGateway, GetNodeHealth, GetSystem],
  },
) {
  static readonly layerLasting = lasting(ReconcileGateway, () => ({
    done: "Gateway reloaded",
    refused: "Could not reload the gateway",
  })).pipe(Layer.provide(ReconcileGateway.layer));
}

export class RecheckNodeHealth extends UiHttpApi.CommandService<RecheckNodeHealth>()(
  "panel/RecheckNodeHealth",
  {
    ...contract,
    group: "runtime",
    endpoint: "recheckNodeHealth",
    invalidates: () => [GetNodeHealth, GetNodeStatus],
  },
) {
  static readonly layerLasting = lasting(RecheckNodeHealth, () => ({
    refused: "Could not run the checks",
  })).pipe(Layer.provide(RecheckNodeHealth.layer));
}

export class ViewAsPerson extends Command.Service<ViewAsPerson>()("panel/ViewAsPerson", {
  args: { personId: Ids.PersonId },
  success: Schema.Void,
  error: Problem,
  invalidates: () => [GetMe],
}) {
  static readonly layer = ViewAsPerson.toLayer(
    Effect.gen(function* () {
      const { system } = yield* AccountOrgNodeClient;
      const { navigate } = yield* Navigation;
      return ({ personId }) =>
        system
          .viewAsPerson({ params: { personId } })
          .pipe(
            changeEyes,
            Effect.mapError(problemOf),
            Effect.andThen(navigate(paths.fleet, { unguarded: true })),
          );
    }),
  );
  static readonly layerLasting = lasting(ViewAsPerson, () => ({
    refused: "Could not view as this person",
  })).pipe(Layer.provide(ViewAsPerson.layer));
}

export const NodeCommandsLive = Layer.mergeAll(
  CreatePerson.layerLasting,
  UpdatePerson.layerLasting,
  ResetPassword.layerLasting,
  RevokePersonSessions.layerLasting,
  UpdateNodeSettings.layerLasting,
  UpdateBuildSettings.layerLasting,
  ClearBuildCache.layerLasting,
  UpdateStartSettings.layerLasting,
  UpdateDockerHubCredential.layerLasting,
  CreateSystemBackup.layerLasting,
  DeleteSystemBackup.layerLasting,
  TestOffsiteBackups.layer,
  MasterKeyCommandsLive,
  CheckSystemUpdate.layerLasting,
  StartSystemUpdate.layerLasting,
  RestartNode.layerLasting,
  UpdateDomainSettings.layerLasting,
  SetPanelHostname.layerLasting,
  ReconcileGateway.layerLasting,
  RecheckNodeHealth.layerLasting,
  ViewAsPerson.layerLasting,
);
