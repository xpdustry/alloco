import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Query } from "effect/ui";

import type { Reads } from "./CursorGate.ts";
import { CursorSync } from "./CursorSync.ts";

const spell = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ordered = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(ordered);
  if (!isRecord(value)) return value;
  const fields = Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(fields.map(([name, each]) => [name, ordered(each)]));
};

export const stringsIn = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  return isRecord(value) ? Object.values(value).flatMap(stringsIn) : [];
};

const identityOf = (query: string, args: unknown) =>
  spell(ordered(args)).pipe(
    Effect.map((spelt) => query + spelt),
    Effect.orDie,
  );

export const live = { staleTime: "Infinity", refetchOnVisibility: false } as const;

export const tracked = <
  Self,
  Name extends string,
  Args extends Schema.Top,
  Success extends Schema.Top,
  Error extends Schema.Top,
>(
  query: Query.Service<Self, Name, Args, Success, Error>,
  reads: Omit<Reads, "group" | "asked"> & {
    readonly ids: (snapshot: Success["Type"], args: Args["Type"]) => ReadonlyArray<string>;
    readonly cursor: (snapshot: Success["Type"]) => string | null;
  },
) =>
  query.toLayer(
    Effect.gen(function* () {
      const fetch = yield* query;
      const sync = yield* CursorSync;
      return Effect.fnUntraced(function* (args: Args["Type"]) {
        const key = yield* identityOf(query.key, args);
        return yield* sync.track(
          {
            ...reads,
            group: query.key,
            asked: stringsIn(args),
            ids: (snapshot: Success["Type"]) => reads.ids(snapshot, args),
            key,
            target: query.entry(args),
          },
          fetch(args),
        );
      });
    }),
  );
