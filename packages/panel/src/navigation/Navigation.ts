import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/ui";

import { createHistoryRouter, type RouterHost } from "../browser/historyRouter.ts";
import { createLeaveGuard } from "../browser/leaveGuard.ts";
import { listen } from "../browser/listen.ts";
import type { LinkKind } from "../ui/Link.ts";
import { readShell } from "../ui/Viewport.ts";
import { inSettings, isRoot, parseRoute, pathOf, screenKey, searchOf } from "./routes.ts";

const SETTLES = "400 millis";

export const Place = Schema.Struct({
  path: Schema.String,
  search: Schema.String,
  entry: Schema.String,
  idx: Schema.Finite,
  kind: Schema.Literals(["push", "replace", "pop"]),
  /** Safari animates an edge swipe itself. */
  animated: Schema.Boolean,
  /** The place before it was deleted, so it cannot stay on screen. */
  deserted: Schema.Boolean,
});
export type Place = typeof Place.Type;

type Router = ReturnType<typeof createHistoryRouter>;

const placeOf = (router: Router): Place => {
  const { id, idx, kind, animated } = router.entry();
  const location = router.getSnapshot();
  return {
    path: pathOf(location),
    search: searchOf(location),
    entry: id,
    idx,
    kind,
    animated,
    deserted: false,
  };
};

const follow = (router: Router, kind: string | undefined, to: string) => {
  if (kind === "up") return router.up(to);
  if (kind === "root") return router.switchRoot(to);
  const section = kind === "section";
  return router.navigate(to, { replace: section || kind === "replace", unguarded: section });
};

const linkOf = (event: MouseEvent) => {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = event.target instanceof Element ? event.target.closest("a[data-link]") : null;
  return anchor instanceof HTMLAnchorElement ? anchor : null;
};

export class Navigation extends Context.Service<
  Navigation,
  {
    readonly places: Stream.Stream<Place>;
    readonly links: Stream.Stream<"reselected">;
    readonly backs: Stream.Stream<void>;
    readonly holds: Stream.Stream<void>;
    readonly mayLeave: Effect.Effect<boolean>;
    readonly release: Effect.Effect<void>;
    readonly stay: Effect.Effect<void>;
    readonly onLeave: (listener: (entry: string) => void) => () => void;
    /** Tells of a step at once, before anything has rendered it. */
    readonly onMove: (listener: () => void) => () => void;
    /** Waits while a place that someone left is still on show, and says whether it was. */
    readonly arrived: Effect.Effect<boolean>;
    readonly setArriving: (arriving: boolean) => void;
    /** Where the address points, which may be ahead of the screen. */
    readonly location: () => string;
    readonly navigate: (
      to: string,
      options?: { readonly kind?: LinkKind; readonly unguarded?: boolean },
    ) => Effect.Effect<void>;
    readonly look: (
      search: string,
      options?: { readonly unguarded?: boolean },
    ) => Effect.Effect<void>;
    readonly leave: (
      within: (location: string) => boolean,
      home: string,
      options?: { readonly unguarded?: boolean },
    ) => Effect.Effect<void>;
    /** Completes a pasted short link in place. */
    readonly resolve: (source: string, expanded: string) => Effect.Effect<void>;
    /** Keeps a choice of the screen on show in its address. */
    readonly replaceView: (name: string, value: string | null) => Effect.Effect<void>;
  }
>()("panel/Navigation") {
  static readonly make = Effect.fn("Navigation.make")(function* (router: Router) {
    const settling = yield* FiberHandle.makeRuntime<never>();
    const guard = createLeaveGuard(router, (action) => {
      settling(Effect.delay(Effect.sync(action), SETTLES));
    });
    let here = router.getSnapshot();
    let isGone = (_location: string) => false;
    const arrival = Latch.makeUnsafe(true);
    let arriving = false;
    const arrived: Effect.Effect<boolean> = Effect.suspend(() =>
      arriving
        ? arrival.await.pipe(Effect.andThen(arrived), Effect.as(true))
        : Effect.succeed(false),
    );
    return Navigation.of({
      places: listen<Place>((emit) =>
        router.subscribe(() => {
          const deserted = isGone(here);
          here = router.getSnapshot();
          emit({ ...placeOf(router), deserted });
        }),
      ),
      links: listen<"reselected">((emit) => {
        const onClick = (event: MouseEvent) => {
          const anchor = linkOf(event);
          if (anchor === null) return;
          event.preventDefault();
          const to = anchor.dataset["to"] ?? anchor.pathname + anchor.search;
          const here = parseRoute(router.getSnapshot());
          const again = isRoot(here) && screenKey(here) === screenKey(parseRoute(to));
          if (anchor.dataset["link"] === "root" && again) emit("reselected");
          else follow(router, anchor.dataset["link"], to);
        };
        const onInput = ({ target }: Event) => {
          if (target instanceof Element && target.closest("[data-quick-filter]") === null)
            guard.brace();
        };
        const onUnload = (event: BeforeUnloadEvent) => {
          if (guard.isBraced()) event.preventDefault();
        };
        document.addEventListener("click", onClick);
        document.addEventListener("beforeinput", onInput, { capture: true });
        globalThis.addEventListener("beforeunload", onUnload);
        return () => {
          globalThis.removeEventListener("beforeunload", onUnload);
          document.removeEventListener("click", onClick);
          document.removeEventListener("beforeinput", onInput, { capture: true });
        };
      }),
      backs: listen<void>((emit) => router.holdBack(() => emit())),
      holds: listen<void>((emit) => {
        const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
        const letGo = guard.hold(emit);
        globalThis.addEventListener("beforeunload", onUnload);
        return () => {
          globalThis.removeEventListener("beforeunload", onUnload);
          letGo();
        };
      }),
      mayLeave: Effect.callback<boolean>((resume) =>
        guard.mayLeave((leave) => resume(Effect.succeed(leave))),
      ),
      release: Effect.sync(guard.release),
      stay: Effect.sync(guard.stay),
      onLeave: router.onLeave,
      onMove: router.subscribe,
      arrived,
      setArriving: (next) => {
        arriving = next;
        if (next) arrival.closeUnsafe();
        else arrival.openUnsafe();
      },
      location: router.getSnapshot,
      navigate: (to, { kind = "push", unguarded = false } = {}) =>
        Effect.sync(() =>
          unguarded
            ? router.navigate(to, { replace: kind === "replace", unguarded })
            : follow(router, kind, to),
        ),
      look: (search, { unguarded = false } = {}) =>
        Effect.sync(() =>
          router.navigate(pathOf(router.getSnapshot()) + search, { replace: false, unguarded }),
        ),
      leave: (within, home, options) =>
        Effect.sync(() => {
          if (options?.unguarded === true) isGone = within;
          router.leave(within, home, options);
        }),
      resolve: (source, expanded) => Effect.sync(() => router.resolve(source, expanded)),
      replaceView: (name, value) => Effect.sync(() => router.replaceView(name, value)),
    });
  });

  static readonly layer = (router: Router) => Layer.effect(Navigation, Navigation.make(router));
}

/** Keeps a choice in the address of the screen on show, as a reload or a shared link needs. */
export class ReplaceView extends Command.Service<ReplaceView>()("panel/ReplaceView", {
  args: { name: Schema.String, value: Schema.NullOr(Schema.String) },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = ReplaceView.toLayer(
    Effect.map(
      Navigation,
      ({ replaceView }) =>
        ({ name, value }) =>
          replaceView(name, value),
    ),
  );
}

export class OpenPath extends Command.Service<OpenPath>()("panel/OpenPath", {
  args: { to: Schema.String, replace: Schema.optionalKey(Schema.Boolean) },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = OpenPath.toLayer(
    Effect.map(
      Navigation,
      ({ navigate }) =>
        ({ to, replace = false }) =>
          navigate(to, { kind: replace ? "replace" : "push", unguarded: true }),
    ),
  );
}

export class AskToLeave extends Command.Service<AskToLeave>()("panel/AskToLeave", {
  success: Schema.Boolean,
  error: Schema.Never,
  mode: "switch",
}) {
  static readonly layer = AskToLeave.toLayer(
    Effect.map(
      Navigation,
      ({ mayLeave }) =>
        () =>
          mayLeave,
    ),
  );
}

export class AnswerHeld extends Command.Service<AnswerHeld>()("panel/AnswerHeld", {
  args: { leave: Schema.Boolean },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = AnswerHeld.toLayer(
    Effect.map(
      Navigation,
      ({ release, stay }) =>
        ({ leave }) =>
          leave ? release : stay,
    ),
  );
}

export const browserRouter = (host: RouterHost) => {
  const router = createHistoryRouter(host);
  // A desktop has no Settings hub, so Back from a page that a phone opened there carries on past it.
  router.setPassed(
    (location) => readShell() === "desktop" && parseRoute(location)._tag === "Settings",
  );
  return { router, first: placeOf(router) };
};

/** Follows a link from code, asking first when something is unsaved. */
export class LookAt extends Command.Service<LookAt>()("panel/LookAt", {
  args: { search: Schema.String, unguarded: Schema.optionalKey(Schema.Boolean) },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = LookAt.toLayer(
    Effect.map(
      Navigation,
      ({ look }) =>
        ({ search, unguarded = false }) =>
          look(search, { unguarded }),
    ),
  );
}

export class GoTo extends Command.Service<GoTo>()("panel/GoTo", {
  args: { to: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = GoTo.toLayer(
    Effect.map(
      Navigation,
      ({ navigate }) =>
        ({ to }) =>
          navigate(to),
    ),
  );
}

/** Completes a pasted short link in place. */
export class ExpandAddress extends Command.Service<ExpandAddress>()("panel/ExpandAddress", {
  args: { source: Schema.String, to: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = ExpandAddress.toLayer(
    Effect.map(
      Navigation,
      ({ resolve }) =>
        ({ source, to }) =>
          resolve(source, to),
    ),
  );
}

const TYPED =
  "input:not([type=range],[type=checkbox],[type=radio]),textarea,[contenteditable=true]";

const isInSettings = (place: string) => {
  const route = parseRoute(place);
  return inSettings(route) || route._tag === "Settings";
};

export class LeaveSettings extends Command.Service<LeaveSettings>()("panel/LeaveSettings", {
  args: {
    home: Schema.String,
    /** From the Escape key, whose first press only takes the focus from a text field. */
    escaped: Schema.Boolean,
  },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = LeaveSettings.toLayer(
    Effect.map(
      Navigation,
      ({ leave }) =>
        ({ home, escaped }) =>
          Effect.suspend(() => {
            const focused = document.activeElement;
            return escaped && focused instanceof HTMLElement && focused.matches(TYPED)
              ? Effect.sync(() => focused.blur())
              : leave(isInSettings, home);
          }),
    ),
  );
}
