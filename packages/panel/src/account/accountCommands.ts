import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import {
  AccountOrgNodeClient,
  contract,
  ListSessions,
  ListTokens,
} from "../access/accountOrgNodeApi.ts";
import { lastingLayer } from "../api/apiBundle.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { changeEyes } from "../api/viewAs.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Problem, problemOf } from "../ui/problem.ts";

export class RevokeSession extends UiHttpApi.CommandService<RevokeSession>()(
  "panel/RevokeSession",
  {
    ...contract,
    group: "auth",
    endpoint: "revokeSession",
    invalidates: () => [ListSessions],
  },
) {
  static readonly layerLasting = lastingLayer(RevokeSession, RevokeSession.layer, () => ({
    done: "Session signed out",
    refused: "Could not sign out the session",
  }));
}

export class MintToken extends UiHttpApi.CommandService<MintToken>()("panel/MintToken", {
  ...contract,
  group: "access",
  endpoint: "mintToken",
  invalidates: () => [ListTokens],
}) {
  static readonly layerLasting = lastingLayer(MintToken, MintToken.layer, () => ({
    refused: "Could not create the token",
  }));
}

export class UpdateToken extends UiHttpApi.CommandService<UpdateToken>()("panel/UpdateToken", {
  ...contract,
  group: "access",
  endpoint: "updateToken",
  invalidates: () => [ListTokens, CheckAccess],
}) {
  static readonly layerLasting = lastingLayer(UpdateToken, UpdateToken.layer, () => ({
    done: "Token saved",
    refused: "Could not save the token",
  }));
}

export class RevokeToken extends UiHttpApi.CommandService<RevokeToken>()("panel/RevokeToken", {
  ...contract,
  group: "access",
  endpoint: "revokeToken",
  invalidates: () => [ListTokens],
}) {
  static readonly layerLasting = lastingLayer(RevokeToken, RevokeToken.layer, () => ({
    done: "Token revoked",
    refused: "Could not revoke the token",
  }));
}

export class PreviewPairing extends UiHttpApi.CommandService<PreviewPairing>()(
  "panel/PreviewPairing",
  {
    ...contract,
    group: "auth",
    endpoint: "previewPairing",
  },
) {
  static readonly layerLasting = lastingLayer(PreviewPairing, PreviewPairing.layer, () => ({
    refused: "Could not read the pairing request",
  }));
}

export class ApprovePairing extends UiHttpApi.CommandService<ApprovePairing>()(
  "panel/ApprovePairing",
  {
    ...contract,
    group: "auth",
    endpoint: "approvePairing",
    invalidates: () => [ListTokens],
  },
) {
  static readonly layerLasting = lastingLayer(ApprovePairing, ApprovePairing.layer, () => ({
    done: "Pairing approved",
    refused: "Could not approve the pairing",
  }));
}

export class DenyPairing extends UiHttpApi.CommandService<DenyPairing>()("panel/DenyPairing", {
  ...contract,
  group: "auth",
  endpoint: "denyPairing",
}) {
  static readonly layerLasting = lastingLayer(DenyPairing, DenyPairing.layer, () => ({
    done: "Pairing denied",
    refused: "Could not deny the pairing",
  }));
}

export class AcceptInvite extends UiHttpApi.CommandService<AcceptInvite>()("panel/AcceptInvite", {
  ...contract,
  group: "auth",
  endpoint: "acceptInvite",
  invalidates: () => [GetMe],
}) {
  static readonly layerLasting = lastingLayer(AcceptInvite, AcceptInvite.layer, () => ({
    done: "Invite accepted",
    refused: "Could not accept the invite",
  }));
}

export class SignUpWithInvite extends UiHttpApi.CommandService<SignUpWithInvite>()(
  "panel/SignUpWithInvite",
  {
    ...contract,
    group: "auth",
    endpoint: "signUp",
  },
) {
  static readonly layerLasting = lastingLayer(SignUpWithInvite, SignUpWithInvite.layer, () => ({
    refused: "Could not create the account",
  }));
}

export class BootstrapNode extends UiHttpApi.CommandService<BootstrapNode>()(
  "panel/BootstrapNode",
  {
    ...contract,
    group: "auth",
    endpoint: "bootstrap",
  },
) {
  static readonly layerLasting = lastingLayer(BootstrapNode, BootstrapNode.layer, () => ({
    refused: "Could not set up the node",
  }));
}

export class UpdatePin extends UiHttpApi.CommandService<UpdatePin>()("panel/UpdatePin", {
  ...contract,
  group: "auth",
  endpoint: "updatePin",
  mode: "queue",
  invalidates: () => [GetMe],
  optimistic: ({ payload: { pin, pinned } }) => [
    GetMe.patch({}, (me) => ({
      ...me,
      pins:
        "projectId" in pin
          ? {
              ...me.pins,
              projects: [
                ...me.pins.projects.filter((id) => id !== pin.projectId),
                ...(pinned ? [pin.projectId] : []),
              ],
            }
          : {
              ...me.pins,
              files: [
                ...me.pins.files.filter(
                  (file) => file.unitId !== pin.unitId || file.path !== pin.path,
                ),
                ...(pinned ? [pin] : []),
              ],
            },
    })),
  ],
}) {
  static readonly layerLasting = lastingLayer(
    UpdatePin,
    UpdatePin.layer,
    ({ payload: { pinned } }) => ({
      refused: pinned ? "Could not pin it" : "Could not unpin it",
    }),
  );
}

export class StopViewing extends Command.Service<StopViewing>()("panel/StopViewing", {
  success: Schema.Void,
  error: Problem,
  invalidates: () => [GetMe],
}) {
  static readonly layer = StopViewing.toLayer(
    Effect.gen(function* () {
      const { auth } = yield* AccountOrgNodeClient;
      const { navigate } = yield* Navigation;
      return () =>
        auth
          .stopViewing()
          .pipe(
            changeEyes,
            Effect.mapError(problemOf),
            Effect.andThen(navigate(paths.node("people"), { unguarded: true })),
          );
    }),
  );
  static readonly layerLasting = lastingLayer(StopViewing, StopViewing.layer, () => ({
    refused: "Could not exit the view",
  }));
}

export const TokenDialogCommandsLive = Layer.mergeAll(
  MintToken.layerLasting,
  UpdateToken.layerLasting,
  ApprovePairing.layerLasting,
  DenyPairing.layerLasting,
  CheckAccess.layerLive,
  ListTokens.layer,
);
