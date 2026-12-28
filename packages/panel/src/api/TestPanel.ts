import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { Subscription } from "effect/ui";
import { TestHost } from "effect/ui/testing";

import { InstallApp } from "../browser/installApp.ts";
import { browserRouter, Navigation } from "../navigation/Navigation.ts";
import { SidebarKeys } from "../shell/SidebarKeys.ts";
import { Notices } from "../ui/notices.ts";
import { PanelThemes } from "../ui/panelTheme.ts";
import { unsavedLayer } from "../ui/unsavedLayer.ts";
import { Screen } from "../ui/Viewport.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { QueriesLive } from "./queries.ts";
import { ServerClient } from "./ServerApi.ts";
import { SessionLive } from "./SessionLive.ts";
import { TestNode } from "./TestNode.ts";

const { router } = browserRouter({
  location: { pathname: "/", search: "", hash: "" },
  history: { state: null, replaceState: () => {}, pushState: () => {}, go: () => {} },
  addEventListener: () => {},
});

const still = Layer.succeed(Screen, {
  shells: Stream.never,
  keyboards: Stream.never,
  frame: Stream.never,
});

export const TestNavigation = Layer.effect(
  Navigation,
  Effect.map(Navigation.make(router), (made) => ({ ...made, links: Stream.never })),
);

const themes = Layer.succeed(PanelThemes, {
  current: Stream.succeed("obsidian" as const),
  pick: () => Effect.void,
});

const installApp = Layer.succeed(InstallApp, {
  ways: Stream.succeed(null),
  install: Effect.void,
});

export const PanelTest = Layer.mergeAll(
  still,
  themes,
  installApp,
  Notices.layer,
  TestNavigation,
  unsavedLayer,
  Layer.succeed(SidebarKeys, { presses: Stream.never }),
).pipe(
  Layer.provideMerge(ServerClient.layer),
  Layer.provideMerge(TestNode.layer),
  Layer.provideMerge(TestHost.layer()),
);

export const followsEvents = Subscription.make(
  "live",
  Stream.unwrap(Effect.map(LiveEvents, ({ follow }) => follow)).pipe(Stream.drain),
);

export const PanelLive = QueriesLive.pipe(Layer.provideMerge(SessionLive));

export const pass = (steps: number, step: Duration.Input = "5 millis") =>
  TestClock.adjust(step).pipe(Effect.andThen(TestHost.settle), Effect.repeat({ times: steps - 1 }));

/** Long enough for the HTTP client to give up on a read that keeps failing. */
export const outlastRetries = pass(30, "100 millis");

export const slowly = <A>(wait: Duration.Input, reply: A) =>
  Effect.map(Ref.make(false), (sent) => ({
    reply: Effect.sleep(wait).pipe(Effect.andThen(Ref.set(sent, true)), Effect.as(reply)),
    sent: Ref.get(sent),
  }));
