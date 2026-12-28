import type { Access } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { UiHttpApi } from "effect/ui";

import { follows, retryFailed } from "./follows.ts";
import { lasting } from "./Mutations.ts";
import { SessionApi, SessionClient } from "./SessionApi.ts";
import { isBetweenEyes } from "./viewAs.ts";

const contract = { api: SessionApi, client: SessionClient } as const;

export class GetMe extends UiHttpApi.QueryService<GetMe>()("panel/GetMe", {
  ...contract,
  ...follows("organisation", "pins"),
  group: "auth",
  endpoint: "me",
  // Every other read waits for this one after a view, so a node that is briefly away must not end it.
  refetchInterval: (result) => (isBetweenEyes() ? "2 seconds" : retryFailed(result)),
}) {}

/** Who sees the panel, and as whom. */
export const eyesOf = ({ person, viewing }: typeof Access.Me.Type) =>
  `${person.id} ${viewing?.by.id ?? ""}`;

export class SignIn extends UiHttpApi.CommandService<SignIn>()("panel/SignIn", {
  ...contract,
  group: "auth",
  endpoint: "login",
  invalidates: () => [GetMe],
}) {}

export class SignOut extends UiHttpApi.CommandService<SignOut>()("panel/SignOut", {
  ...contract,
  group: "auth",
  endpoint: "logout",
}) {
  static readonly layerLasting = lasting(SignOut, () => ({
    refused: "Could not sign out",
    invalidates: [GetMe],
  })).pipe(Layer.provide(SignOut.layer));
}
