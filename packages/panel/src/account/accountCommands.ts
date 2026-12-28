import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { changeEyes } from "../api/viewAs.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import {
  AccountOrgNodeClient,
  contract,
  ListSessions,
  ListTokens,
} from "./shared/accountOrgNodeApi.ts";

export class RevokeSession extends UiHttpApi.CommandService<RevokeSession>()(
  "panel/RevokeSession",
  {
    ...contract,
    group: "auth",
    endpoint: "revokeSession",
    invalidates: () => [ListSessions],
  },
) {
  static readonly layerLasting = lasting(RevokeSession, () => ({
    done: "Session signed out",
    refused: "Could not sign out the session",
  })).pipe(Layer.provide(RevokeSession.layer));
}

export class MintToken extends UiHttpApi.CommandService<MintToken>()("panel/MintToken", {
  ...contract,
  group: "access",
  endpoint: "mintToken",
  invalidates: () => [ListTokens],
}) {
  static readonly layerLasting = lasting(MintToken, () => ({
    refused: "Could not create the token",
  })).pipe(Layer.provide(MintToken.layer));
}

export class UpdateToken extends UiHttpApi.CommandService<UpdateToken>()("panel/UpdateToken", {
  ...contract,
  group: "access",
  endpoint: "updateToken",
  invalidates: () => [ListTokens, CheckAccess],
}) {
  static readonly layerLasting = lasting(UpdateToken, () => ({
    done: "Token saved",
    refused: "Could not save the token",
  })).pipe(Layer.provide(UpdateToken.layer));
}

export class RevokeToken extends UiHttpApi.CommandService<RevokeToken>()("panel/RevokeToken", {
  ...contract,
  group: "access",
  endpoint: "revokeToken",
  invalidates: () => [ListTokens],
}) {
  static readonly layerLasting = lasting(RevokeToken, () => ({
    done: "Token revoked",
    refused: "Could not revoke the token",
  })).pipe(Layer.provide(RevokeToken.layer));
}

export class PreviewPairing extends UiHttpApi.CommandService<PreviewPairing>()(
  "panel/PreviewPairing",
  {
    ...contract,
    group: "auth",
    endpoint: "previewPairing",
  },
) {
  static readonly layerLasting = lasting(PreviewPairing, () => ({
    refused: "Could not read the pairing request",
  })).pipe(Layer.provide(PreviewPairing.layer));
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
  static readonly layerLasting = lasting(ApprovePairing, () => ({
    done: "Pairing approved",
    refused: "Could not approve the pairing",
  })).pipe(Layer.provide(ApprovePairing.layer));
}

export class DenyPairing extends UiHttpApi.CommandService<DenyPairing>()("panel/DenyPairing", {
  ...contract,
  group: "auth",
  endpoint: "denyPairing",
}) {
  static readonly layerLasting = lasting(DenyPairing, () => ({
    done: "Pairing denied",
    refused: "Could not deny the pairing",
  })).pipe(Layer.provide(DenyPairing.layer));
}

export class AcceptInvite extends UiHttpApi.CommandService<AcceptInvite>()("panel/AcceptInvite", {
  ...contract,
  group: "auth",
  endpoint: "acceptInvite",
  invalidates: () => [GetMe],
}) {
  static readonly layerLasting = lasting(AcceptInvite, () => ({
    done: "Invite accepted",
    refused: "Could not accept the invite",
  })).pipe(Layer.provide(AcceptInvite.layer));
}

export class SignUpWithInvite extends UiHttpApi.CommandService<SignUpWithInvite>()(
  "panel/SignUpWithInvite",
  {
    ...contract,
    group: "auth",
    endpoint: "signUp",
  },
) {
  static readonly layerLasting = lasting(SignUpWithInvite, () => ({
    refused: "Could not create the account",
  })).pipe(Layer.provide(SignUpWithInvite.layer));
}

export class BootstrapNode extends UiHttpApi.CommandService<BootstrapNode>()(
  "panel/BootstrapNode",
  {
    ...contract,
    group: "auth",
    endpoint: "bootstrap",
  },
) {
  static readonly layerLasting = lasting(BootstrapNode, () => ({
    refused: "Could not set up the node",
  })).pipe(Layer.provide(BootstrapNode.layer));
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
  static readonly layerLasting = lasting(UpdatePin, ({ payload: { pinned } }) => ({
    refused: pinned ? "Could not pin it" : "Could not unpin it",
  })).pipe(Layer.provide(UpdatePin.layer));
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
  static readonly layerLasting = lasting(StopViewing, () => ({
    refused: "Could not exit the view",
  })).pipe(Layer.provide(StopViewing.layer));
}
