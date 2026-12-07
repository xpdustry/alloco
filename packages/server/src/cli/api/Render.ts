import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Settings from "./Settings.ts";

export const Compact = Context.Reference<boolean>("alloco/cli/api/Render/Compact", {
  defaultValue: () => false,
});

const encodePretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeCompact = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const json = (value: unknown) =>
  Effect.flatMap(Compact, (compact) =>
    Effect.flatMap(Effect.orDie((compact ? encodeCompact : encodePretty)(value)), Console.log),
  );

export const answer = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  human: (value: S["Type"]) => ReadonlyArray<string>,
) => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema));
  return Effect.fn("Render.answer")(function* (value: S["Type"]) {
    if (yield* Settings.Json) {
      const wire = yield* Effect.orDie(encode(value));
      return yield* json(wire);
    }
    for (const line of human(value)) yield* Console.log(line);
  });
};

export const done = Effect.fn("Render.done")(function* (line: string, wire: object = {}) {
  if (yield* Settings.Json) return yield* json({ ok: true, ...wire });
  yield* Console.log(line);
});

export const table = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
  empty = "(none)",
): ReadonlyArray<string> => {
  if (rows.length === 0) return [empty];
  const widths = Arr.map(headers, (header, column) =>
    Math.max(header.length, ...Arr.map(rows, (row) => (row[column] ?? "").length)),
  );
  const line = (cells: ReadonlyArray<string>) =>
    Arr.join(
      Arr.map(cells, (cell, column) => cell.padEnd(widths[column] ?? 0)),
      "  ",
    ).trimEnd();
  return [line(headers), ...Arr.map(rows, line)];
};

export const fields = (pairs: ReadonlyArray<readonly [string, string]>): ReadonlyArray<string> => {
  const width = Math.max(0, ...Arr.map(pairs, ([key]) => key.length));
  return Arr.map(pairs, ([key, value]) => `${`${key}:`.padEnd(width + 1)} ${value}`);
};

export const when = (at: DateTime.DateTime | null) => (at === null ? "-" : DateTime.formatIso(at));

export const orDash = (value: string | number | null | undefined) =>
  value === null || value === undefined || value === "" ? "-" : String(value);
