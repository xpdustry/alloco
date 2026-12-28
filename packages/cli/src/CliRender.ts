import * as NodeTty from "node:tty";

import { Printable, Terminal } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Settings from "./CliSettings.ts";
import * as Seconds from "./DurationFlags.ts";

export const Compact = Context.Reference<boolean>("alloco/cli/Compact", {
  defaultValue: () => false,
});

/** Whether stdout is a terminal: what is piped elsewhere gets a file's text as it is. */
export const Interactive = Context.Reference<boolean>("alloco/cli/Interactive", {
  defaultValue: () => NodeTty.isatty(1),
});

/** Whether stdin is a terminal: a person typing, not an MCP client or a pipe. */
export const InteractiveIn = Context.Reference<boolean>("alloco/cli/InteractiveIn", {
  defaultValue: () => NodeTty.isatty(0),
});

/** Whether stderr is a terminal, which stdout being one says nothing about. */
export const InteractiveErr = Context.Reference<boolean>("alloco/cli/InteractiveErr", {
  defaultValue: () => NodeTty.isatty(2),
});

/**
 * A program's own output (a console, a log, a file's text), shown with its colours, tabs and line
 * breaks: everything else that steers a terminal is dropped, as the node and the panel drop it.
 */
export interface Program {
  readonly program: string;
}

export const program = (text: string): Program => ({ program: text });

export type Line = string | Program;

/** The only escapes `Terminal.keepStyles` keeps are SGR, rewritten to this 7-bit form. */
const SGR = "\u001b[";
/** SGR parameters that reset every style. */
const RESETS = /^0*m/u;

/**
 * Resets a program's styles where its text ends, so none it left open colours or hides what the
 * CLI or the shell prints next.
 */
const closed = (styled: string) => {
  const last = styled.lastIndexOf(SGR);
  return last === -1 || RESETS.test(styled.slice(last + SGR.length)) ? styled : `${styled}${SGR}0m`;
};

/**
 * A line as a terminal can show it without obeying it. Names, causes, alert and error details, DNS
 * records and build errors are written by whoever runs a server or publishes a record, not by
 * whoever reads them here, so no human-readable line is printed as it came; `--json` output is the
 * wire's own and left to its reader.
 */
const shown = (line: Line) =>
  typeof line === "string" ? Printable.escape(line) : closed(Terminal.keepStyles(line.program));

export const out = (line: Line) => Console.log(shown(line));

export const err = (line: Line) => Console.error(shown(line));

const encodePretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeCompact = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const json = (value: unknown) =>
  Effect.flatMap(Compact, (compact) =>
    Effect.flatMap(Effect.orDie((compact ? encodeCompact : encodePretty)(value)), Console.log),
  );

export const answer = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  human: (value: S["Type"], now: DateTime.Utc) => ReadonlyArray<Line>,
) => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema));
  return Effect.fn("Render.answer")(function* (value: S["Type"]) {
    if (yield* Settings.Json) {
      const wire = yield* Effect.orDie(encode(value));
      return yield* json(wire);
    }
    const now = yield* DateTime.now;
    for (const line of human(value, now)) yield* out(line);
  });
};

export const tableAnswer = <S extends Schema.Codec<unknown, unknown>, Row>(
  schema: S,
  headers: ReadonlyArray<string>,
  rows: (value: S["Type"], now: DateTime.Utc) => ReadonlyArray<Row>,
  row: (item: Row, now: DateTime.Utc) => ReadonlyArray<string>,
  options?: {
    readonly empty?: string;
    readonly footer?: (value: S["Type"], now: DateTime.Utc) => ReadonlyArray<Line>;
  },
) =>
  answer(schema, (value, now) => [
    ...table(
      headers,
      Arr.map(rows(value, now), (item) => row(item, now)),
      options?.empty,
    ),
    ...(options?.footer === undefined ? [] : options.footer(value, now)),
  ]);

export const fieldsAnswer = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  pairs: (value: S["Type"], now: DateTime.Utc) => ReadonlyArray<readonly [string, string]>,
) => answer(schema, (value, now) => fields(pairs(value, now)));

interface PresenterSpec<
  Item extends Schema.Codec<unknown, unknown>,
  List extends Schema.Codec<unknown, unknown>,
> {
  readonly item: Item;
  readonly list: List;
  readonly items: (list: List["Type"]) => ReadonlyArray<Item["Type"]>;
  readonly headers: ReadonlyArray<string>;
  readonly row: (item: Item["Type"], now: DateTime.Utc) => ReadonlyArray<string>;
  readonly fields?: (
    item: Item["Type"],
    now: DateTime.Utc,
  ) => ReadonlyArray<readonly [string, string]>;
  readonly empty?: string;
  readonly footer?: (list: List["Type"], now: DateTime.Utc) => ReadonlyArray<Line>;
}

type RenderValue<S extends Schema.Codec<unknown, unknown>> = (
  value: S["Type"],
) => Effect.Effect<void>;

/** Unified presenter for a resource that renders as both a single item/snapshot and a list. */
export function presenter<
  Item extends Schema.Codec<unknown, unknown>,
  List extends Schema.Codec<unknown, unknown>,
  Snapshot extends Schema.Codec<unknown, unknown>,
>(
  spec: PresenterSpec<Item, List> & {
    readonly snapshot: {
      readonly schema: Snapshot;
      readonly get: (snapshot: Snapshot["Type"]) => Item["Type"];
    };
  },
): {
  readonly one: RenderValue<Item>;
  readonly list: RenderValue<List>;
  readonly snapshot: RenderValue<Snapshot>;
};
export function presenter<
  Item extends Schema.Codec<unknown, unknown>,
  List extends Schema.Codec<unknown, unknown>,
>(
  spec: PresenterSpec<Item, List> & { readonly snapshot?: undefined },
): {
  readonly one: RenderValue<Item>;
  readonly list: RenderValue<List>;
};
export function presenter<
  Item extends Schema.Codec<unknown, unknown>,
  List extends Schema.Codec<unknown, unknown>,
  Snapshot extends Schema.Codec<unknown, unknown> = Item,
>(
  spec: PresenterSpec<Item, List> & {
    readonly snapshot?:
      | {
          readonly schema: Snapshot;
          readonly get: (snapshot: Snapshot["Type"]) => Item["Type"];
        }
      | undefined;
  },
) {
  const showItemLines = (item: Item["Type"], now: DateTime.Utc): ReadonlyArray<Line> =>
    spec.fields !== undefined
      ? fields(spec.fields(item, now))
      : table(spec.headers, [spec.row(item, now)], spec.empty);
  const showOne = answer(spec.item, showItemLines);
  const showList = tableAnswer(spec.list, spec.headers, spec.items, spec.row, {
    ...(spec.empty === undefined ? {} : { empty: spec.empty }),
    ...(spec.footer === undefined ? {} : { footer: spec.footer }),
  });
  const snapSpec = spec.snapshot;
  if (snapSpec === undefined) {
    return { one: showOne, list: showList };
  }
  return {
    one: showOne,
    list: showList,
    snapshot: answer(snapSpec.schema, (snap, now) => showItemLines(snapSpec.get(snap), now)),
  };
}

export const done = Effect.fn("Render.done")(function* (line: string, wire: object = {}) {
  if (yield* Settings.Json) return yield* json({ ok: true, ...wire });
  yield* out(line);
});

/** Cells are escaped before they are measured, so a spelled-out character keeps its column. */
export const table = (
  headers: ReadonlyArray<string>,
  cells: ReadonlyArray<ReadonlyArray<string>>,
  empty = "(none)",
): ReadonlyArray<string> => {
  if (cells.length === 0) return [empty];
  const rows = Arr.map(cells, Arr.map(Printable.escape));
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

/** How long before `now` something was, in its largest whole unit: `12s`, `5m`, `3h`, `2d`. */
export const age = (at: DateTime.DateTime, now: DateTime.DateTime) => {
  const seconds = Math.max(
    0,
    Math.floor((DateTime.toEpochMillis(now) - DateTime.toEpochMillis(at)) / 1000),
  );
  const [unit, size] = Seconds.UNITS.find(([, size]) => seconds >= size) ?? Seconds.UNITS[3];
  return `${Math.floor(seconds / size)}${unit}`;
};
