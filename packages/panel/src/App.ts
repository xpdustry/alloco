import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Head, type Query, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "./api/refetch.ts";
import { eyesOf, GetMe } from "./api/session.ts";
import { SessionLive } from "./api/SessionLive.ts";
import { isBetweenEyes, showAs } from "./api/viewAs.ts";
import { ReloadIfReplaced } from "./browser/pageBuild.ts";
import { Navigation, Place } from "./navigation/Navigation.ts";
import { parseRoute } from "./navigation/routes.ts";
import { scrollToTop } from "./shell/screenMotion.ts";
import { Spinner } from "./ui/Icons.ts";
import { LazyPending } from "./ui/LazyPending.ts";
import { PanelFailed } from "./ui/NotFound.ts";
import { problemOf } from "./ui/problem.ts";
import { ShellKind, Viewport } from "./ui/Viewport.ts";

const Shell = Component.lazy("Shell", () =>
  import("./shell/Shell.ts").then((module) => module.Shell),
);
const SignInScreen = Component.lazy("SignInScreen", () =>
  import("./account/SignInScreen.ts").then((module) => module.SignInScreen),
);
const NodeSetupScreen = Component.lazy("NodeSetupScreen", () =>
  import("./account/NodeSetupScreen.ts").then((module) => module.NodeSetupScreen),
);
const SignedOutInvite = Component.lazy("SignedOutInvite", () =>
  import("./account/AcceptInviteScreen.ts").then((module) => module.SignedOutInvite),
);

const AppMessage = UiSchema.TaggedEnum({
  Moved: { place: Place },
  LearnedViewer: { viewer: Schema.NullOr(Schema.String), until: Schema.NullOr(Schema.Finite) },
  FailedSession: {},
  EndedView: {},
  ReselectedRoot: {},
});

const ScrollToTop = Command.make("ScrollToTop", {}, () => scrollToTop);

/** How long to wait past the hour, should this device's clock run ahead of the node's. */
const PAST_END = 15_000;

/** The node ends a view by the clock and tells no one, so this asks again as it runs out. */
const WaitViewEnd = Command.make(
  "WaitViewEnd",
  { args: { until: Schema.Finite }, mode: "switch" },
  ({ until }) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Effect.sleep(Math.max(until - now, PAST_END))),
      Effect.as(AppMessage.EndedView()),
    ),
);

const ShowAs = Command.make("ShowAs", { args: { viewing: Schema.Boolean } }, ({ viewing }) =>
  Effect.sync(() => showAs(viewing)),
);

const Session = Schema.Struct({
  viewer: Schema.NullOr(Schema.String),
  ended: Schema.Finite,
});

type Me = Query.Result<typeof GetMe>;

const viewerOf = (me: Me) => {
  if (me.waiting) return undefined;
  if (AsyncResult.isSuccess(me)) {
    return eyesOf(me.value);
  }
  return AsyncResult.isFailure(me) && problemOf(me.cause).status === 401 ? null : undefined;
};

/** The node answered, but not as this panel expects, as when it is of another build. */
const isMisread = (me: Me) => {
  if (me.waiting || !AsyncResult.isFailure(me)) return false;
  const { status, unreachable } = problemOf(me.cause);
  return status !== 401 && unreachable !== true;
};

const contentOf = (
  h: Html.H<typeof AppMessage.Type>,
  me: Me,
  options: { readonly place: Place; readonly mac: boolean },
) => {
  const { place, mac } = options;
  const splash = h.main
    .key("splash")
    .class("visible-frame grid w-full place-items-center")
    .children(Spinner(h, "text-muted-foreground"));
  const failed = (error: unknown) => PanelFailed(h, { error, pending: me.waiting });
  const fallback = (result: Component.Lazy.Result) =>
    result._tag === "Failure"
      ? h.main
          .key("lost")
          .class("visible-frame grid w-full grid-cols-[minmax(0,32rem)] place-content-center p-4")
          .children(LazyPending(h, result))
      : splash;
  if (AsyncResult.isFailure(me) && problemOf(me.cause).status === 401) {
    const route = parseRoute(place.path);
    if (route._tag === "NodeSetup") return NodeSetupScreen(h, { key: "setup", fallback });
    return route._tag === "AcceptInvite"
      ? SignedOutInvite(h, { key: "invite", fallback })
      : SignInScreen(h, { key: "sign-in", fallback });
  }
  if (AsyncResult.isFailure(me) && isBetweenEyes()) return failed(me.cause);
  const known = AsyncResult.value(me);
  if (Option.isSome(known))
    return Shell(h, {
      key: `shell:${eyesOf(known.value)}`,
      props: { place, me: known.value, mac },
      fallback,
    });
  return AsyncResult.isFailure(me) ? failed(me.cause) : splash;
};

const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ shell: ShellKind, place: Place, mac: Schema.Boolean }),
  model: Schema.Struct({ place: Place, session: Session }),
  message: AppMessage,
  queries: {
    me: {
      query: GetMe,
      args: () => ({}),
      onChange: (me) => {
        if (isMisread(me)) return AppMessage.FailedSession();
        const viewer = viewerOf(me);
        const until = AsyncResult.isSuccess(me) ? me.value.viewing?.until : undefined;
        return viewer === undefined
          ? undefined
          : AppMessage.LearnedViewer({
              viewer,
              until: until === undefined ? null : DateTime.toEpochMillis(until),
            });
      },
    },
  },
}).make({
  init: ($) => ({ place: $.props.place, session: { viewer: null, ended: 0 } }),
  update: {
    Moved: ($, { place }) => $.evolve({ place }),
    LearnedViewer: ($, { viewer, until }) => {
      const next = $.evolve({
        session: ({ viewer: before, ended }) => ({
          viewer,
          ended: before === null || before === viewer ? ended : ended + 1,
        }),
      }).run(ShowAs.make({ viewing: until !== null }).pipe(Command.asNoop));
      return until === null ? next : next.run(WaitViewEnd.make({ until }));
    },
    FailedSession: ($) => $.run(ReloadIfReplaced.make().pipe(Command.asNoop)),
    EndedView: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    ReselectedRoot: ($) => $.run(ScrollToTop.make().pipe(Command.asNoop)),
  },
  subscriptions: () => [
    Subscription.make(
      "places",
      Stream.unwrap(Effect.map(Navigation, ({ places }) => places)).pipe(
        Stream.map((place) => AppMessage.Moved({ place })),
      ),
    ),
    Subscription.make(
      "links",
      Stream.unwrap(Effect.map(Navigation, ({ links }) => links)).pipe(
        Stream.map(() => AppMessage.ReselectedRoot()),
      ),
    ),
  ],
  head: () => [Head.title("Alloco")],
  view: (h, { place }) =>
    Viewport(h, {
      props: { initial: h.props.shell },
      view: () => contentOf(h, h.queries.me, { place, mac: h.props.mac }),
    }),
});

export const App = Component.provide(AppNoDeps, {
  key: (_, { session }) => session.ended,
  layer: () => SessionLive,
});
