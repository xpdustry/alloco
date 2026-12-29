/** The proto3 wire format, for messages declared as schemas whose fields know their number. */
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const VARINT = 0;
const FIXED64 = 1;
const BLOCK = 2;
const FIXED32 = 5;

interface Wire {
  readonly number: number;
  readonly kind: "string" | "bytes" | "bool" | "int" | Wired;
  readonly many?: "list" | "map";
}

/** What reads and writes a message without its type. */
interface Wired {
  readonly write: (message: object) => Uint8Array;
  readonly read: (bytes: Uint8Array) => object;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly protobuf?: Wire | undefined;
    }
  }
}

/** What may be left out of a message to encode: every field, at any depth. */
export type Init<A> = A extends Uint8Array | string | number | boolean
  ? A
  : A extends ReadonlyArray<infer E>
    ? ReadonlyArray<Init<E>>
    : { readonly [K in keyof A]?: Init<A[K]> | undefined };

export interface Codec<A> {
  readonly encode: (message: Init<A>) => Uint8Array;
  readonly decode: (bytes: Uint8Array) => Result.Result<A, Error>;
}

export interface Message<Fields extends Schema.Struct.Fields> extends Codec<
  Schema.Struct<Fields>["Type"]
> {
  readonly schema: Schema.Struct<Fields>;
  readonly wired: Wired;
}

const wire = (protobuf: Wire) => ({ protobuf });

export const string = (number: number) => Schema.String.annotate(wire({ number, kind: "string" }));
export const bytes = (number: number) =>
  Schema.Uint8Array.annotate(wire({ number, kind: "bytes" }));
export const bool = (number: number) => Schema.Boolean.annotate(wire({ number, kind: "bool" }));
/** Any integer or enum. */
export const int = (number: number) => Schema.Int.annotate(wire({ number, kind: "int" }));
export const strings = (number: number) =>
  Schema.Array(Schema.String).annotate(wire({ number, kind: "string", many: "list" }));
export const stringMap = (number: number) =>
  Schema.Record(Schema.String, Schema.String).annotate(
    wire({ number, kind: "string", many: "map" }),
  );
export const embedded = <F extends Schema.Struct.Fields>(number: number, inner: Message<F>) =>
  Schema.optionalKey(inner.schema.annotate(wire({ number, kind: inner.wired })));
export const list = <F extends Schema.Struct.Fields>(number: number, inner: Message<F>) =>
  Schema.Array(inner.schema).annotate(wire({ number, kind: inner.wired, many: "list" }));
export const messageMap = <F extends Schema.Struct.Fields>(number: number, inner: Message<F>) =>
  Schema.Record(Schema.String, inner.schema).annotate(
    wire({ number, kind: inner.wired, many: "map" }),
  );

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const varint = (value: number) => {
  const written: Array<number> = [];
  let rest = BigInt.asUintN(64, BigInt(value));
  for (; rest > 0x7fn; rest >>= 7n) written.push(Number(rest & 0x7fn) | 0x80);
  return Uint8Array.of(...written, Number(rest));
};

const block = (number: number, content: Uint8Array) =>
  Buffer.concat([varint(number * 8 + BLOCK), varint(content.length), content]);

const writeOne = (number: number, kind: Wire["kind"], value: unknown): Uint8Array => {
  if (typeof value === "string") return block(number, encoder.encode(value));
  if (value instanceof Uint8Array) return block(number, value);
  if (typeof kind === "object" && Predicate.isObject(value))
    return block(number, kind.write(value));
  return Buffer.concat([varint(number * 8 + VARINT), varint(Number(value))]);
};

const writeField = ({ number, kind, many }: Wire, value: unknown): ReadonlyArray<Uint8Array> => {
  if (value === undefined) return [];
  if (many === "list" && Array.isArray(value)) {
    return value.map((each) => writeOne(number, kind, each));
  }
  if (many === "map" && Predicate.isObject(value)) {
    return Object.entries(value).map(([key, each]) =>
      block(number, Buffer.concat([writeOne(1, "string", key), writeOne(2, kind, each)])),
    );
  }
  return [writeOne(number, kind, value)];
};

/** Each field in `input`: a varint as a number, anything else as its bytes. */
const fieldsIn = function* (input: Uint8Array) {
  let at = 0;
  const take = (length: number) => {
    if (at + length > input.length) throw new Error("The message ends too early.");
    at += length;
    return input.subarray(at - length, at);
  };
  const number = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const [byte = 0] = take(1);
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return Number(BigInt.asIntN(64, value));
    }
  };
  while (at < input.length) {
    const tag = number();
    const type = tag % 8;
    const field = Math.floor(tag / 8);
    if (type === VARINT) yield [field, number()] as const;
    else if (type === BLOCK) yield [field, take(number())] as const;
    else if (type === FIXED64 || type === FIXED32) take(type === FIXED64 ? 8 : 4);
    else throw new Error(`The message has a field of unknown type ${type}.`);
  }
};

const EMPTY = { string: "", bytes: new Uint8Array(), bool: false, int: 0 } as const;
const emptyOf = (kind: Wire["kind"]) => (typeof kind === "object" ? undefined : EMPTY[kind]);

const readOne = (kind: Wire["kind"], value: number | Uint8Array) => {
  if (typeof value === "number") return kind === "bool" ? value !== 0 : value;
  if (typeof kind === "object") return kind.read(value);
  return kind === "string" ? decoder.decode(value) : value.slice();
};

const readEntry = (kind: Wire["kind"], entry: Uint8Array): readonly [string, unknown] => {
  const parts = new Map<number, number | Uint8Array>(fieldsIn(entry));
  const [key, value] = [parts.get(1), parts.get(2)];
  return [
    key instanceof Uint8Array ? decoder.decode(key) : "",
    value === undefined && typeof kind === "object"
      ? kind.read(EMPTY.bytes)
      : value === undefined
        ? emptyOf(kind)
        : readOne(kind, value),
  ];
};

const readField = (
  { number, kind, many }: Wire,
  found: ReadonlyArray<readonly [number, number | Uint8Array]>,
) => {
  const own = found.flatMap(([field, value]) => (field === number ? [value] : []));
  if (many === "list") return own.map((value) => readOne(kind, value));
  if (many === "map") {
    return Object.fromEntries(
      own.flatMap((entry) => (typeof entry === "number" ? [] : [readEntry(kind, entry)])),
    );
  }
  const last = own.at(-1);
  return last === undefined ? emptyOf(kind) : readOne(kind, last);
};

export const message = <const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): Message<Fields> => {
  const schema = Schema.Struct(fields);
  const wires = Object.entries(fields).map(([name, field]) => {
    const own = Schema.resolveAnnotations(field)?.["protobuf"];
    if (own === undefined) throw new Error(`${name} has no protobuf field number`);
    return [name, own] as const;
  });
  const wired: Wired = {
    write: (given) => {
      const values = new Map<string, unknown>(Object.entries(given));
      return Buffer.concat(wires.flatMap(([name, own]) => writeField(own, values.get(name))));
    },
    read: (input) => {
      const found = [...fieldsIn(input)];
      return Object.fromEntries(
        wires.flatMap(([name, own]) => {
          const value = readField(own, found);
          return value === undefined ? [] : [[name, value]];
        }),
      );
    },
  };
  const isMessage = Schema.is(schema);
  return {
    schema,
    wired,
    encode: wired.write,
    decode: (input) =>
      Result.flatMap(
        Result.try({
          try: () => wired.read(input),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
        (value) =>
          isMessage(value)
            ? Result.succeed(value)
            : Result.fail(new Error("The message does not match its schema.")),
      ),
  };
};

const anyFields = { type_url: string(1), value: bytes(2) };
export const Any = message(anyFields);
export type Any = typeof Any.schema.Type;

/** A message that travels as an `Any`, under the name containerd knows its type by. */
export const packable = <const Fields extends Schema.Struct.Fields>(
  type_url: string,
  fields: Fields,
) => {
  const codec = message(fields);
  const pack = (value: Init<Schema.Struct<Fields>["Type"]>): Any => ({
    type_url,
    value: codec.encode(value),
  });
  return { ...codec, pack };
};
