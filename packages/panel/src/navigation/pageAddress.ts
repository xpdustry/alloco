import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription } from "effect/ui";

import { listen } from "../browser/listen.ts";
import { Navigation } from "./Navigation.ts";

export const PageQuery = Schema.Struct({ search: Schema.String, hash: Schema.String });
export type PageQuery = typeof PageQuery.Type;

interface PageAddressShape {
  readonly read: Effect.Effect<PageQuery>;
  readonly hashes: Stream.Stream<void>;
  readonly dropHash: Effect.Effect<void>;
}

const addressOf = (window: Window): PageAddressShape => ({
  read: Effect.sync(() => ({ search: window.location.search, hash: window.location.hash })),
  hashes: listen<void>((emit) => {
    const onChange = () => emit();
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }),
  dropHash: Effect.sync(() =>
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    ),
  ),
});

export const PageAddress = Context.Reference<PageAddressShape>("panel/PageAddress", {
  defaultValue: () => addressOf(globalThis.window),
});

export const queryStream = <M>(learn: (query: PageQuery) => M) =>
  Subscription.make(
    "query",
    Stream.unwrap(
      Effect.gen(function* () {
        const { read, hashes } = yield* PageAddress;
        const { places } = yield* Navigation;
        return Stream.make(undefined).pipe(
          Stream.concat(
            Stream.merge(
              Stream.map(places, () => undefined),
              hashes,
            ),
          ),
          Stream.mapEffect(() => read),
          Stream.map(learn),
        );
      }),
    ),
  );

export const panelOrigin = () => globalThis.location.origin;

export class DropHash extends Command.Service<DropHash>()("panel/DropHash", {
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = DropHash.toLayer(
    Effect.map(
      PageAddress,
      ({ dropHash }) =>
        () =>
          dropHash,
    ),
  );
}
