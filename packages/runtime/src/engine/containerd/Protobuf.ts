// @effect-diagnostics experimentalApiUsage:off
import * as Arr from "effect/Array";
import { ProtobufDescriptor, ProtobufMessage } from "effect/protobuf";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

const OPTIONAL = 1;
const REPEATED = 3;
const INT64 = 3;
const INT32 = 5;
const BOOL = 8;
const STRING = 9;
const MESSAGE = 11;
const BYTES = 12;
const UINT32 = 13;
const JS_NUMBER = 2;

interface Wire {
  readonly field: ProtobufDescriptor.FieldDescriptorProto;
  readonly message?: Declared;
  /** Set for a `map<string, …>`: the wire form of its values. */
  readonly mapValue?: Wire;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly protobuf?: Wire | undefined;
    }
  }
}

interface Declared {
  readonly name: string;
  readonly proto: ProtobufDescriptor.DescriptorProto;
  readonly uses: ReadonlyArray<Declared>;
}

/** What may be left out of a message to encode: every field, at any depth. */
export type Init<A> = A extends Uint8Array | string | number | boolean
  ? A
  : A extends ReadonlyArray<infer E>
    ? ReadonlyArray<Init<E>>
    : { readonly [K in keyof A]?: Init<A[K]> | undefined };

export interface Codec<A> {
  readonly typeName: string;
  readonly encode: (
    message: Init<A>,
  ) => Result.Result<Uint8Array<ArrayBuffer>, ProtobufMessage.ProtobufMessageError>;
  readonly decode: (bytes: Uint8Array) => Result.Result<A, ProtobufMessage.ProtobufMessageError>;
}

export interface Message<Fields extends Schema.Struct.Fields> extends Codec<
  Schema.Struct<Fields>["Type"]
> {
  readonly schema: Schema.Struct<Fields>;
  readonly declared: Declared;
}

type FieldType = ProtobufDescriptor.FieldDescriptorProto_Type;

const singular = (number: number, type: FieldType): Wire => ({
  field: { number, label: OPTIONAL, type },
});

const annotation = (protobuf: Wire) => ({ protobuf });

export const string = (number: number) =>
  Schema.String.annotate(annotation(singular(number, STRING)));
export const bytes = (number: number) =>
  Schema.Uint8Array.annotate(annotation(singular(number, BYTES)));
export const bool = (number: number) => Schema.Boolean.annotate(annotation(singular(number, BOOL)));
export const uint32 = (number: number) => Schema.Int.annotate(annotation(singular(number, UINT32)));
/** Also reads an enum, which has the same wire form. */
export const int32 = (number: number) => Schema.Int.annotate(annotation(singular(number, INT32)));
export const int64 = (number: number) =>
  Schema.Int.annotate(
    annotation({ field: { ...singular(number, INT64).field, options: { jstype: JS_NUMBER } } }),
  );

export const strings = (number: number) =>
  Schema.Array(Schema.String).annotate(
    annotation({ field: { number, label: REPEATED, type: STRING } }),
  );

export const stringMap = (number: number) =>
  Schema.Record(Schema.String, Schema.String).annotate(
    annotation({ field: { number, label: REPEATED }, mapValue: singular(2, STRING) }),
  );

const nested = (number: number, message: Declared): Wire => ({
  ...singular(number, MESSAGE),
  message,
});

export const embedded = <Fields extends Schema.Struct.Fields>(
  number: number,
  { schema, declared }: Message<Fields>,
) => Schema.optionalKey(schema.annotate(annotation(nested(number, declared))));

export const list = <Fields extends Schema.Struct.Fields>(
  number: number,
  { schema, declared }: Message<Fields>,
) =>
  Schema.Array(schema).annotate(
    annotation({ field: { number, label: REPEATED, type: MESSAGE }, message: declared }),
  );

export const messageMap = <Fields extends Schema.Struct.Fields>(
  number: number,
  { schema, declared }: Message<Fields>,
) =>
  Schema.Record(Schema.String, schema).annotate(
    annotation({ field: { number, label: REPEATED }, mapValue: nested(2, declared) }),
  );

const reference = (message: Declared | undefined) =>
  message === undefined ? {} : { type_name: `.${message.name}` };

const entryName = (field: string) => `${Str.replaceAll("_", "")(field)}Entry`;

const wireOf = (typeName: string, name: string, schema: Schema.Constraint): Wire => {
  const wire = Schema.resolveAnnotations(schema)?.["protobuf"];
  if (wire === undefined) throw new Error(`${typeName}.${name} has no protobuf field number`);
  return wire;
};

const declare = (typeName: string, fields: Schema.Struct.Fields): Declared => {
  const name = Str.replaceAll(".", "_")(typeName);
  const wires = Arr.map(
    Record.toEntries(fields),
    ([key, schema]) => [key, wireOf(typeName, key, schema)] as const,
  );
  return {
    name,
    uses: Arr.flatMap(wires, ([, wire]) => {
      const used = wire.mapValue?.message ?? wire.message;
      return used === undefined ? [] : [used];
    }),
    proto: {
      name,
      field: Arr.map(wires, ([key, wire]) => ({
        ...wire.field,
        name: key,
        ...reference(wire.message),
        ...(wire.mapValue === undefined
          ? {}
          : { type: MESSAGE, type_name: `.${name}.${entryName(key)}` }),
      })),
      nested_type: Arr.flatMap(wires, ([key, { mapValue }]) =>
        mapValue === undefined
          ? []
          : [
              {
                name: entryName(key),
                options: { map_entry: true },
                field: [
                  { name: "key", number: 1, label: OPTIONAL, type: STRING },
                  { ...mapValue.field, name: "value", ...reference(mapValue.message) },
                ],
              },
            ],
      ),
    },
  };
};

const reachable = (message: Declared, found = new Map<string, Declared>()) => {
  if (!found.has(message.name)) {
    found.set(message.name, message);
    for (const used of message.uses) reachable(used, found);
  }
  return found;
};

const resolve = (message: Declared): ProtobufDescriptor.MessageDescriptor => {
  const registry = Result.getOrThrow(
    ProtobufDescriptor.make([
      {
        name: `${message.name}.proto`,
        syntax: "proto3",
        message_type: Arr.map(Arr.fromIterable(reachable(message).values()), ({ proto }) => proto),
      },
    ]),
  );
  const descriptor = registry.getMessage(message.name);
  if (descriptor === undefined) throw new Error(`${message.name} did not resolve`);
  return descriptor;
};

export const message = <const Fields extends Schema.Struct.Fields>(
  typeName: string,
  fields: Fields,
): Message<Fields> => {
  const schema = Schema.Struct(fields);
  const declared = declare(typeName, fields);
  const descriptor = resolve(declared);
  const encode = ProtobufMessage.encode(descriptor);
  const decode = ProtobufMessage.decode(descriptor, { readUnknownFields: false });
  const isMessage = Schema.is(schema);
  return {
    typeName,
    schema,
    declared,
    encode,
    decode: (input) =>
      Result.flatMap(decode(input), (value) =>
        isMessage(value)
          ? Result.succeed(value)
          : Result.fail(
              new ProtobufMessage.ProtobufMessageError({
                message: `${typeName} does not match its schema`,
                path: [],
              }),
            ),
      ),
  };
};
