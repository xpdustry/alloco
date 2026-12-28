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
} from "../access/accountOrgNodeApi.ts";
import { GetNotifications, ListAlerts } from "../alerts/alertsApi.ts";
import { lastingLayer } from "../api/apiBundle.ts";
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
  static readonly layerLasting = lastingLayer(CreatePerson, CreatePerson.layer, () => ({
    done: "Person created",
    refused: "Could not create the person",
  }));
}

export class UpdatePerson extends UiHttpApi.CommandService<UpdatePerson>()("panel/UpdatePerson", {
  ...contract,
  group: "system",
  endpoint: "updatePerson",
  invalidates: () => [ListPeople, GetMe],
}) {
  static readonly layerLasting = lastingLayer(UpdatePerson, UpdatePerson.layer, () => ({
    done: "Person updated",
    refused: "Could not update the person",
  }));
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
  static readonly layerLasting = lastingLayer(ResetPassword, ResetPassword.layer, () => ({
    done: "Password reset",
    refused: "Could not reset the password",
  }));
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
  static readonly layerLasting = lastingLayer(
    RevokePersonSessions,
    RevokePersonSessions.layer,
    () => ({
      done: "Signed out of all sessions",
      refused: "Could not sign the person out",
    }),
  );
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
      ...(payload.crowdsec === undefined ? [] : [GetNodeHealth]),
      ...(payload.systemBackupS3 === undefined && payload.keepSystemBackups === undefined
        ? []
        : [GetOffsiteBackups]),
    ],
  },
) {
  static readonly layerLasting = lastingLayer(UpdateNodeSettings, UpdateNodeSettings.layer, () => ({
    done: "Node settings saved",
    refused: "Could not save the node settings",
  }));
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
  static readonly layerLasting = lastingLayer(
    UpdateBuildSettings,
    UpdateBuildSettings.layer,
    () => ({
      done: "Build settings saved",
      refused: "Could not save the build settings",
    }),
  );
}

export class ClearBuildCache extends UiHttpApi.CommandService<ClearBuildCache>()(
  "panel/ClearBuildCache",
  { ...contract, group: "system", endpoint: "clearBuildCache", invalidates: () => [] },
) {
  static readonly layerLasting = lastingLayer(ClearBuildCache, ClearBuildCache.layer, () => ({
    refused: "Could not clear the build cache",
  }));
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
  static readonly layerLasting = lastingLayer(
    UpdateStartSettings,
    UpdateStartSettings.layer,
    () => ({
      done: "Start settings saved",
      refused: "Could not save the start settings",
    }),
  );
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
  static readonly layerLasting = lastingLayer(
    UpdateDockerHubCredential,
    UpdateDockerHubCredential.layer,
    () => ({
      done: "Docker Hub credential saved",
      refused: "Could not save the Docker Hub credential",
    }),
  );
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
  static readonly layerLasting = lastingLayer(CreateSystemBackup, CreateSystemBackup.layer, () => ({
    done: "Backup created",
    refused: "Could not create the backup",
  }));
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
  static readonly layerLasting = lastingLayer(DeleteSystemBackup, DeleteSystemBackup.layer, () => ({
    done: "Backup deleted",
    refused: "Could not delete the backup",
  }));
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
  static readonly layerLasting = lastingLayer(ConfirmMasterKey, ConfirmMasterKey.layer, () => ({
    done: "Master key marked as saved",
    refused: "Could not confirm the saved key",
  }));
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
  static readonly layerLasting = lastingLayer(CheckSystemUpdate, CheckSystemUpdate.layer, () => ({
    refused: "Could not check for updates",
  }));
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
  static readonly layerLasting = lastingLayer(StartSystemUpdate, StartSystemUpdate.layer, () => ({
    done: "Update started",
    refused: "Could not start the update",
  }));
}

export class RestartNode extends UiHttpApi.CommandService<RestartNode>()("panel/RestartNode", {
  ...contract,
  group: "system",
  endpoint: "restartSystem",
  invalidates: () => [GetSystemUpdate, GetNodeSettings, GetNodeIdentity],
}) {
  static readonly layerLasting = lastingLayer(RestartNode, RestartNode.layer, () => ({
    done: "Restart started",
    refused: "Could not restart Alloco",
  }));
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
  static readonly layerLasting = lastingLayer(
    UpdateDomainSettings,
    UpdateDomainSettings.layer,
    () => ({
      done: "DNS resolvers saved",
      refused: "Could not save the DNS resolvers",
    }),
  );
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
  static readonly layerLasting = lastingLayer(SetPanelHostname, SetPanelHostname.layer, () => ({
    done: "Panel hostname saved",
    refused: "Could not save the panel hostname",
  }));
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
  static readonly layerLasting = lastingLayer(ReconcileGateway, ReconcileGateway.layer, () => ({
    done: "Gateway reloaded",
    refused: "Could not reload the gateway",
  }));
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
  static readonly layerLasting = lastingLayer(RecheckNodeHealth, RecheckNodeHealth.layer, () => ({
    refused: "Could not run the checks",
  }));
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
  static readonly layerLasting = lastingLayer(ViewAsPerson, ViewAsPerson.layer, () => ({
    refused: "Could not view as this person",
  }));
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
