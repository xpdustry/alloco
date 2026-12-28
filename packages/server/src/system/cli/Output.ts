import * as Arr from "effect/Array";
import { CliError, type GlobalFlag } from "effect/cli";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OfflineFailed extends Schema.TaggedError<OfflineFailed>()("OfflineFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const usage = (message: string) =>
  Console.error(`error: ${message}`).pipe(
    Effect.andThen(Effect.fail(CliError.ValidationError.make({ message }))),
  );

export type JsonSetting = GlobalFlag.Setting<"json", boolean>;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

export const print = Effect.fn("Output.print")(function* <A>(
  json: JsonSetting,
  value: A,
  human: (value: A) => ReadonlyArray<string>,
) {
  if (yield* json) {
    const text = yield* Effect.orDie(encodeJson(value));
    return yield* Console.log(text);
  }
  for (const line of human(value)) yield* Console.log(line);
});

export const orDash = (value: string | null) => value ?? "-";

export const fields = (rows: ReadonlyArray<readonly [string, string]>): ReadonlyArray<string> => {
  const widest = Arr.reduce(rows, 0, (width, [label]) => Math.max(width, label.length));
  return Arr.map(
    rows,
    ([label, value]) => `${label}${" ".repeat(widest - label.length + 2)}${value}`,
  );
};

export const when = (millis: number | null) =>
  millis === null ? "-" : DateTime.formatIso(DateTime.makeUnsafe(millis));
