import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Query } from "effect/ui";

import type { Topic } from "../api/changes.ts";
import { CursorSync } from "../api/CursorSync.ts";
import { stringsIn } from "../api/tracked.ts";

export const PAGE_SIZE = 25;

interface Load {
  readonly cursor: string;
  readonly ids: ReadonlyArray<string>;
  readonly reader: Fiber.Fiber<unknown, unknown>;
}

const spell = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * One cache entry holds every page. It is as old as its first page, so later pages keep the first
 * page's event cursor and an event between two pages still refreshes the list.
 */
export const trackedPages = <
  Self,
  Name extends string,
  Args extends Schema.Top,
  Page extends Schema.Top & { readonly Type: { readonly cursor: string } },
  Item extends { readonly id: string },
  Cursor extends Schema.Top,
  Error extends Schema.Top,
  R,
>(
  query: Query.InfiniteService<Self, Name, Args, Page, Item, Cursor, Error>,
  topics: ReadonlyArray<Topic>,
  source: Effect.Effect<
    (
      args: Args["Type"],
      before: Cursor["Type"] | undefined,
    ) => Effect.Effect<Page["Type"], Error["Type"]>,
    never,
    R
  >,
) =>
  query.toLayer(
    Effect.gen(function* () {
      const read = yield* source;
      const sync = yield* CursorSync;
      const loads = new Map<string, Load>();
      return Effect.fnUntraced(function* (
        args: Args["Type"],
        cursor: Option.Option<Cursor["Type"]>,
      ) {
        const key = query.key + (yield* Effect.orDie(spell(args)));
        const reader = yield* Effect.fiber;
        const before = Option.isNone(cursor) ? undefined : loads.get(key);
        const merged = (page: Page["Type"]): Load => ({
          cursor: before?.cursor ?? page.cursor,
          ids: [...(before?.ids ?? []), ...query.items([page]).map(({ id }) => id)],
          reader,
        });
        const entry = {
          group: query.key,
          topics,
          asked: stringsIn(args),
          key,
          target: query.entry(args),
        };
        const fetch = read(args, Option.getOrUndefined(cursor)).pipe(
          Effect.tap((page) => Effect.sync(() => loads.set(key, merged(page)))),
        );
        if (before === undefined || before.reader === reader)
          return yield* sync.track(
            {
              ...entry,
              shape: "list",
              ids: (page: Page["Type"]) => merged(page).ids,
              cursor: (page: Page["Type"]) => merged(page).cursor,
            },
            fetch,
          );
        const appended = yield* sync.track(
          {
            ...entry,
            shape: "list",
            ids: () => loads.get(key)?.ids ?? before.ids,
            cursor: () => before.cursor,
          },
          Effect.exit(fetch),
        );
        return yield* appended;
      });
    }),
  );
