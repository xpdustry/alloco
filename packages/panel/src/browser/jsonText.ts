import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeUnknownOption(Json);
const decode = Schema.decodeUnknownOption(Json);
const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** Empty for a value that JSON cannot express. */
export const jsonText = (value: unknown) => Option.getOrElse(encode(value), () => "");

/** What a value becomes once written as JSON and read back. */
export const throughJson = (value: unknown) => Option.getOrUndefined(decode(jsonText(value)));

export const stringsIn = (text: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeStrings(text), () => []);
