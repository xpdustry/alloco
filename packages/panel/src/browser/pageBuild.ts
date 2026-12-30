import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { attempt } from "./keptDraft.ts";

/** The build of the node that served this page. Null on the dev server, which reloads by itself. */
export const PageBuild = Context.Reference<string | null>("panel/PageBuild", {
  defaultValue: () => null,
});

export const readPageBuild = () =>
  document.querySelector('meta[name="alloco-build"]')?.getAttribute("content") ?? null;

const RELOADED = "alloco:reloaded-for-build";

/** Reloads for `build`, once in the life of the tab. False after that, as a cache or a second node can still answer with another build. */
export const reloadFor = Effect.fn("PageBuild.reloadFor")(function* (build: string) {
  const first = yield* attempt(() => {
    const tried = (sessionStorage.getItem(RELOADED) ?? "").split("\n");
    if (tried.includes(build)) return false;
    sessionStorage.setItem(RELOADED, [...tried, build].join("\n"));
    return true;
  }, false);
  if (first) yield* Effect.sync(() => globalThis.location.reload());
  return first;
});

const SERVED = /<meta name="alloco-build" content="([^"]+)"/u;

/** Reloads a page that an update left behind. Its API may have moved, and the events that tell of a new build with it. */
export class ReloadIfReplaced extends Command.Service<ReloadIfReplaced>()(
  "panel/ReloadIfReplaced",
  { success: Schema.Void, error: Schema.Never, mode: "switch" },
) {
  static readonly layer = ReloadIfReplaced.toLayer(
    Effect.gen(function* () {
      const loaded = yield* PageBuild;
      const http = yield* HttpClient.HttpClient;
      const reload = Effect.gen(function* () {
        if (loaded === null) return;
        const page = yield* http.get("/").pipe(
          Effect.flatMap(({ text }) => text),
          Effect.timeout("10 seconds"),
        );
        const served = SERVED.exec(page)?.[1];
        if (served !== undefined && served !== loaded) yield* reloadFor(served);
      }).pipe(Effect.ignore);
      return () => reload;
    }),
  );
}
