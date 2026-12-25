import * as Layer from "effect/Layer";
import { Query } from "effect/ui";

import { composerLayer } from "../console/composer.ts";
import { consoleAsksLayer } from "./ConsoleAsks.ts";
import { CursorSync } from "./CursorSync.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { LatestReadings, LiveReadings } from "./LiveReadings.ts";
import { Mutations } from "./Mutations.ts";
import { RetryReads } from "./refetch.ts";
import { GetMe, SignIn, SignOut } from "./session.ts";
import { SessionClient } from "./SessionApi.ts";

export const SessionLive = Layer.mergeAll(
  LiveReadings.layer,
  RetryReads.layer,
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
  Layer.provideMerge(GetMe.layerLive),
  Layer.provideMerge(CursorSync.layer),
  Layer.provideMerge(Query.layer()),
  Layer.provide(SessionClient.layer),
);
