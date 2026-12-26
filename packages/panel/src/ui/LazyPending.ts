import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type Component, Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Callout } from "./Callout.ts";
import { Spinner } from "./Icons.ts";

const RELOADED = "alloco:reloaded-for-chunk";
/** A page that lasts this long was healthy, and may reload again for the same code. */
const HEALTHY_MS = 60_000;

/** Reloading while the node is down would leave the person on the error page of the browser or a proxy. */
const reloadOnceAnswered = Effect.fnUntraced(
  function* (lost: string) {
    const tried =
      performance.now() < HEALTHY_MS ? (sessionStorage.getItem(RELOADED) ?? "").split("\n") : [];
    if (tried.includes(lost)) return;
    yield* HttpClient.get("/").pipe(
      Effect.filterOrFail(
        ({ status }) => status === 200,
        () => "down",
      ),
      Effect.timeout("10 seconds"),
      Effect.retry(Schedule.spaced("1 second")),
    );
    sessionStorage.setItem(RELOADED, [...tried, lost].join("\n"));
    location.reload();
  },
  (recovery) => Effect.ignore(recovery),
);

const Recover = Mount.makeStream("Recover", { args: { lost: Schema.String } }, (_, { lost }) =>
  Stream.fromEffectDrain(reloadOnceAnswered(lost)),
);

/** Stands in for code that is loading, or that did not load, as an update replaced it or the node restarts. */
export const LazyPending = <M>(
  h: Html.H<M>,
  result: Component.Lazy.Result,
  /** For what has no place of its own to show it in, such as a dialog. */
  quiet = false,
) => {
  const hidden = h.div.attr("hidden", "");
  const recover =
    result._tag === "Failure" ? Recover({ lost: String(Cause.squash(result.cause)) }) : null;
  if (quiet) return recover === null ? hidden : hidden.onMount(recover);
  return recover !== null
    ? h.div.onMount(recover).children(
        Callout(h, {
          tone: "warning",
          title: "This part of the panel did not load",
          children: [
            "The node may be restarting. This page continues on its own once the node answers. If it does not, reload it.",
          ],
        }),
      )
    : h.div
        .class("grid flex-1 place-items-center py-24")
        .children(Spinner(h, "text-muted-foreground"));
};

/** Loads code that is about to be shown. */
export const preloadAll = (loads: ReadonlyArray<Component.Lazy.Any> = []) =>
  Promise.all(loads.map((each) => each.preload())).then(() => {});
