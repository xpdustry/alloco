import * as Layer from "effect/Layer";
import { Reactivity } from "effect/reactivity";
import { Query } from "effect/ui";

import { ReloadIfReplaced } from "../browser/pageBuild.ts";
import { composerLayer } from "../console/composer.ts";
import { consoleAsksLayer } from "./ConsoleRequests.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { LatestReadings, LiveReadings } from "./LiveReadings.ts";
import { Mutations } from "./Mutations.ts";
import { RetryReads } from "./refetch.ts";
import { GetMe, SignIn, SignOut } from "./session.ts";
import { SessionClient } from "./SessionApi.ts";

export const SessionLive = Layer.mergeAll(
  LiveReadings.layer,
  RetryReads.layer,
  ReloadIfReplaced.layer,
  SignIn.layer,
  SignOut.layerLasting,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      LiveEvents.layer,
      Mutations.layer,
      LatestReadings.layer,
      composerLayer,
      consoleAsksLayer,
    ),
  ),
  Layer.provideMerge(GetMe.layer),
  Layer.provideMerge(Query.layer()),
  Layer.provideMerge(Reactivity.layer),
  Layer.provide(SessionClient.layer),
);
