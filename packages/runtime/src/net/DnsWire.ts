/* DNS messages (RFC 1035, section 4) with the EDNS OPT record (RFC 6891). */
import * as Arr from "effect/Array";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import type { Ipv4, Ipv6 } from "./Ipam.ts";

const HEADER_BYTES = 12;
const MAX_NAME_BYTES = 255;
const MAX_LABEL_BYTES = 63;
const FRAME_PREFIX_BYTES = 2;
/** A pointer to the question's name, which starts right after the header. */
const QUESTION_NAME = [0xc0, HEADER_BYTES];
const CLASS_IN = 1;
const EDNS_UDP_BYTES = 1232;

export const Type = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  AAAA: 28,
  OPT: 41,
  DS: 43,
  DNSKEY: 48,
  ANY: 255,
} as const;

export const Rcode = {
  success: 0,
  formatError: 1,
  serverFailure: 2,
  noSuchName: 3,
  notImplemented: 4,
  refused: 5,
} as const;
export type Rcode = (typeof Rcode)[keyof typeof Rcode];

export interface Query {
  /** Lower case, without the final dot. The root is the empty string. */
  readonly name: string;
  readonly type: number;
  readonly edns: boolean;
  readonly bytes: Uint8Array;
  readonly end: number;
}

export type Answer =
  | { readonly type: "A"; readonly address: Ipv4; readonly owner?: string }
  | { readonly type: "AAAA"; readonly address: Ipv6; readonly owner?: string }
  | { readonly type: "CNAME" | "PTR"; readonly target: string; readonly owner?: string };

const word = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const long = (value: number) => [...word(value >>> 16), ...word(value & 0xffff)];
const wordAt = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

const text = new TextDecoder();
const encoder = new TextEncoder();

/** Reads an uncompressed name: a query's only name has nothing before it to point to. */
const readName = (bytes: Uint8Array, start: number) => {
  const labels: Array<string> = [];
  let at = start;
  while (at < bytes.length && at - start < MAX_NAME_BYTES) {
    const length = bytes[at] ?? 0;
    if (length === 0) return Option.some({ name: labels.join(".").toLowerCase(), end: at + 1 });
    if (length > MAX_LABEL_BYTES) return Option.none();
    labels.push(text.decode(bytes.subarray(at + 1, at + 1 + length)));
    at += 1 + length;
  }
  return Option.none();
};

const encodeName = (name: string): Option.Option<ReadonlyArray<number>> => {
  const labels = Arr.map(name.split("."), (label) => encoder.encode(label));
  const fits = labels.every((label) => label.length > 0 && label.length <= MAX_LABEL_BYTES);
  const wire = [...Arr.flatMap(labels, (label) => [label.length, ...label]), 0];
  return fits && wire.length <= MAX_NAME_BYTES ? Option.some(wire) : Option.none();
};

export type Unanswerable =
  /** Too short to hold an ID, or itself a response: answering one could start a loop. */
  { readonly _tag: "Ignored" } | { readonly _tag: "Malformed"; readonly response: Uint8Array };

const headerOf = (bytes: Uint8Array, rcode: Rcode, answers: number, extra: number) => {
  const recursionDesired = (bytes[2] ?? 0) & 0x01;
  const opcode = (bytes[2] ?? 0) & 0x78;
  // QR and AA, then RA.
  return [
    ...bytes.subarray(0, 2),
    0x84 | opcode | recursionDesired,
    0x80 | rcode,
    ...word(1),
    ...word(answers),
    ...word(0),
    ...word(extra),
  ];
};

const malformed = (bytes: Uint8Array, rcode: Rcode): Result.Result<never, Unanswerable> => {
  const header = Uint8Array.from(headerOf(bytes, rcode, 0, 0));
  header[5] = 0;
  return Result.fail({ _tag: "Malformed", response: header });
};

export const readQuery = (bytes: Uint8Array): Result.Result<Query, Unanswerable> => {
  const flags = bytes[2] ?? 0;
  if (bytes.length < HEADER_BYTES || (flags & 0x80) !== 0) {
    return Result.fail({ _tag: "Ignored" });
  }
  if ((flags & 0x78) !== 0) return malformed(bytes, Rcode.notImplemented);
  const name = wordAt(bytes, 4) === 1 ? readName(bytes, HEADER_BYTES) : Option.none();
  if (Option.isNone(name) || name.value.end + 4 > bytes.length) {
    return malformed(bytes, Rcode.formatError);
  }
  const end = name.value.end + 4;
  if (wordAt(bytes, end - 2) !== CLASS_IN) return malformed(bytes, Rcode.refused);
  // The OPT record's name is the root: one zero byte before its type.
  const edns = wordAt(bytes, 10) > 0 && bytes[end] === 0 && wordAt(bytes, end + 1) === Type.OPT;
  return Result.succeed({
    name: name.value.name,
    type: wordAt(bytes, name.value.end),
    edns,
    bytes,
    end,
  });
};

const dataOf = (answer: Answer): Option.Option<ReadonlyArray<number>> => {
  switch (answer.type) {
    case "A":
      return Option.map(Result.getSuccess(NetAddress.ipv4FromString(answer.address)), (address) =>
        Array.from(NetAddress.ipv4ToOctets(address)),
      );
    case "AAAA":
      return Option.map(Result.getSuccess(NetAddress.ipv6FromString(answer.address)), (address) =>
        Arr.flatMap(NetAddress.ipv6ToSegments(address), word),
      );
    case "CNAME":
    case "PTR":
      return encodeName(answer.target);
  }
};

const recordOf =
  (ttlSeconds: number) =>
  (answer: Answer): ReadonlyArray<ReadonlyArray<number>> =>
    Option.match(
      Option.all([
        dataOf(answer),
        answer.owner === undefined ? Option.some(QUESTION_NAME) : encodeName(answer.owner),
      ]),
      {
        onNone: () => [],
        onSome: ([data, owner]) => [
          [
            ...owner,
            ...word(Type[answer.type]),
            ...word(CLASS_IN),
            ...long(ttlSeconds),
            ...word(data.length),
            ...data,
          ],
        ],
      },
    );

export const respond = (
  query: Query,
  rcode: Rcode,
  answers: ReadonlyArray<Answer> = [],
  ttlSeconds = 0,
): Uint8Array => {
  const records = Arr.flatMap(answers, recordOf(ttlSeconds));
  const opt = query.edns ? [0, ...word(Type.OPT), ...word(EDNS_UDP_BYTES), 0, 0, 0, 0, 0, 0] : [];
  return Uint8Array.from([
    ...headerOf(query.bytes, rcode, records.length, query.edns ? 1 : 0),
    ...query.bytes.subarray(HEADER_BYTES, query.end),
    ...Arr.flatten(records),
    ...opt,
  ]);
};

export const withId = (bytes: Uint8Array, id: number): Uint8Array => {
  const copy = Uint8Array.from(bytes);
  copy.set(word(id));
  return copy;
};

export const idOf = (bytes: Uint8Array) => wordAt(bytes, 0);

export const answers = (query: Query, id: number, response: Uint8Array): boolean =>
  response.length >= query.end &&
  idOf(response) === id &&
  ((response[2] ?? 0) & 0x80) !== 0 &&
  readName(response, HEADER_BYTES).pipe(
    Option.exists(({ name, end }) => name === query.name && wordAt(response, end) === query.type),
  );

/** Over TCP, each message follows its length (RFC 1035, section 4.2.2). */
export const frame = (message: Uint8Array): Uint8Array =>
  Uint8Array.from([...word(message.length), ...message]);

export const takeFrame = (bytes: Uint8Array) => {
  const end = FRAME_PREFIX_BYTES + wordAt(bytes, 0);
  return bytes.length < FRAME_PREFIX_BYTES || bytes.length < end
    ? Option.none()
    : Option.some({
        message: bytes.slice(FRAME_PREFIX_BYTES, end),
        rest: bytes.slice(end),
      });
};
