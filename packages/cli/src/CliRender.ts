import * as NodeTty from "node:tty";

import { Access, Bytes, Printable, Terminal } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export const Interactive = Context.Reference<boolean>("alloco/cli/Interactive", {
  defaultValue: () => NodeTty.isatty(1),
});

export const InteractiveIn = Context.Reference<boolean>("alloco/cli/InteractiveIn", {
  defaultValue: () => NodeTty.isatty(0),
});

export const InteractiveErr = Context.Reference<boolean>("alloco/cli/InteractiveErr", {
  defaultValue: () => NodeTty.isatty(2),
});

/** A program's own output, shown with its colours, tabs and line breaks. */
interface Program {
  readonly program: string;
}

export const program = (text: string): Program => ({ program: text });

export type Line = string | Program;

/**
 * A line as a terminal can show it without obeying it: whoever runs a server or publishes a DNS
 * record chose much of what is printed here. A program's styles end where its text does.
 */
const shown = (line: Line) => {
  if (Predicate.isString(line)) return Printable.escape(line);
  const styled = Terminal.keepStyles(line.program);
  return styled.includes("\u001b[") ? `${styled}\u001b[0m` : styled;
};

export const out = (line: Line) => Console.log(shown(line));

export const err = (line: Line) => Console.error(shown(line));

export const outAll = (lines: ReadonlyArray<Line>) =>
  Effect.forEach(lines, out, { concurrency: 1, discard: true });

const encodePretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const json = (value: unknown) =>
  Effect.flatMap(Effect.orDie(encodePretty(value)), Console.log);

/** `value` on one line, for output read one document at a time. */
export const jsonLine = (value: unknown) =>
  Effect.flatMap(Effect.orDie(encodeLine(value)), Console.log);

/** The value at a dotted `path`, or `undefined`. */
export const at = (value: unknown, path: string): unknown =>
  Arr.reduce(path.split("."), value, (inner, key) =>
    Predicate.hasProperty(inner, key) ? inner[key] : undefined,
  );

const roleName = (roleId: unknown) => {
  const builtIn = Arr.findFirst(Access.BUILT_IN_ROLES, (role) => role.id === roleId);
  return builtIn._tag === "Some" ? Str.toLowerCase(builtIn.value.name) : String(roleId);
};

const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === "" || Arr.isArrayEmpty(Arr.ensure(value));

/** `value` in one cell, in the unit its `key` names. */
const cell = (key: string, value: unknown): string => {
  if (isEmpty(value)) return "-";
  if (Predicate.isBoolean(value)) return value ? "yes" : "no";
  if (Predicate.isNumber(value)) {
    if (/(?:^b|B)ytes(?:Total|Max)?$|^size$/u.test(key)) return Bytes.format(value);
    if (/Mi[Bb]$/u.test(key)) return Bytes.format(value * Bytes.MiB);
    return key.endsWith("Millis") ? `${value}m` : String(value);
  }
  if (Array.isArray(value))
    return Arr.join(
      Arr.map(value, (one) => cell(key, one)),
      ", ",
    );
  if (Predicate.isObject(value)) {
    const given = Arr.filter(Object.entries(value), ([, inner]) => !isEmpty(inner));
    return Arr.join(
      Arr.map(given, ([name, inner]) => `${name}=${cell(name, inner)}`),
      " ",
    );
  }
  return key === "roleId" ? roleName(value) : String(value);
};

export const isRow = (value: unknown): value is object =>
  Predicate.isObject(value) && !Array.isArray(value);

/** `columns` are dotted paths, each headed by its last word, or `HEADING=path`. */
const table = (rows: ReadonlyArray<unknown>, columns: string): ReadonlyArray<string> => {
  if (rows.length === 0) return ["(none)"];
  const paths = Arr.map(columns.split(" "), (column) => {
    const [heading = "", path = heading] = column.split("=");
    return { heading: Str.toUpperCase(heading.split(".").at(-1) ?? ""), path };
  });
  const cells = [
    Arr.map(paths, ({ heading }) => heading),
    ...Arr.map(rows, (row) =>
      Arr.map(paths, ({ path }) =>
        Printable.escape(cell(path.split(".").at(-1) ?? "", at(row, path))),
      ),
    ),
  ];
  const widths = Arr.map(paths, (_, column) =>
    Math.max(...Arr.map(cells, (row) => row[column]?.length ?? 0)),
  );
  return Arr.map(cells, (row) =>
    Arr.join(
      Arr.map(row, (text, column) => text.padEnd(widths[column] ?? 0)),
      "  ",
    ).trimEnd(),
  );
};

type Entries = ReadonlyArray<readonly [string, unknown]>;

/** Each field that is set on a line of its own; a list or a long text starts below its name. */
const fields = (entries: Entries, prefix = ""): ReadonlyArray<string> =>
  Arr.flatMap(entries, ([key, inner]) => {
    const name = `${prefix}${key}`;
    if (isEmpty(inner)) return [];
    if (Array.isArray(inner) && inner.some(isRow)) {
      return [`${name}:`, ...Arr.map(inner, (one) => `  ${cell(key, one)}`)];
    }
    if (isRow(inner)) return fields(Object.entries(inner), `${name}.`);
    const text = cell(key, inner);
    return text.includes("\n")
      ? [`${name}:`, ...Arr.map(text.trimEnd().split("\n"), (line) => `  ${line}`)]
      : [`${name}: ${text}`];
  });

const PAGING: ReadonlySet<string> = new Set(["cursor", "nextBefore", "nextCursor", "next"]);

/** An answer of the node as a person reads it: a list as a table of `columns`, all else as fields. */
export const human = (answer: unknown, columns?: string): ReadonlyArray<string> => {
  if (Array.isArray(answer)) return Arr.flatMap(answer, (one) => human(one));
  if (!isRow(answer)) return [String(answer)];
  const entries: Entries = Arr.filter(Object.entries(answer), ([key]) => !PAGING.has(key));
  const older = at(answer, "nextBefore") ?? at(answer, "nextCursor");
  const next = at(answer, "next");
  const more = [
    ...(Predicate.isString(older) ? [`(older: --before ${older})`] : []),
    ...(Predicate.isString(next) ? [`(older: --cursor ${next})`] : []),
  ];
  const values = Arr.map(entries, ([, value]) => value);
  const list = values.find(Array.isArray);
  if (columns !== undefined && list !== undefined) return [...table(list, columns), ...more];
  const [only] = values;
  return values.length === 1 && isRow(only) ? human(only) : [...fields(entries), ...more];
};
