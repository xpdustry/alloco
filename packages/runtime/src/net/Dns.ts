/** DNS messages (RFC 1035, section 4), as far as a project's own names need them. */
import * as Arr from "effect/Array";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import type { Endpoint } from "./Topology.ts";

const HEADER_BYTES = 12;
const MAX_NAME_BYTES = 255;
const MAX_LABEL_BYTES = 63;
const TTL_SECONDS = 5;
const LOCAL_SUFFIX = ".internal";
const TYPE = { A: 1, AAAA: 28 } as const;
export const RCODE = { success: 0, serverFailure: 2, noSuchName: 3 } as const;

export interface Query {
  /** Lower case, without the final dot. The root is the empty string. */
  readonly name: string;
  readonly type: number;
  readonly bytes: Uint8Array;
  /** Where the question ends. */
  readonly end: number;
}

const text = new TextDecoder();

const word = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const wordAt = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

/** Reads the one question of a message. Its name has nothing before it that it could point to. */
const readQuestion = (bytes: Uint8Array): Query | undefined => {
  const labels: Array<string> = [];
  let at = HEADER_BYTES;
  while (at < bytes.length && at < HEADER_BYTES + MAX_NAME_BYTES) {
    const length = bytes[at] ?? 0;
    at += 1;
    if (length === 0) {
      const name = labels.join(".").toLowerCase();
      const end = at + 4;
      return end > bytes.length ? undefined : { name, type: wordAt(bytes, at), bytes, end };
    }
    if (length > MAX_LABEL_BYTES) return undefined;
    labels.push(text.decode(bytes.subarray(at, at + length)));
    at += length;
  }
  return undefined;
};

/** `undefined` for what is not a plain query. Answering a response could start a loop. */
export const readQuery = (bytes: Uint8Array) =>
  ((bytes[2] ?? 0) & 0xf8) === 0 && wordAt(bytes, 4) === 1 ? readQuestion(bytes) : undefined;

const addressBytes = (address: string) =>
  address.includes(":")
    ? Arr.flatMap(
        NetAddress.ipv6ToSegments(Result.getOrThrow(NetAddress.ipv6FromString(address))),
        word,
      )
    : Arr.map(address.split("."), Number);

/** Answers with a record of the asked type for each `data`. */
export const respond = (
  { bytes, type, end }: Query,
  rcode: number,
  records: ReadonlyArray<ReadonlyArray<number>> = [],
) => {
  const recursionDesired = (bytes[2] ?? 0) & 1;
  // The name of each record points to the question's.
  const record = (data: ReadonlyArray<number>) => [
    ...word(0xc000 | HEADER_BYTES),
    ...word(type),
    ...word(1),
    ...word(0),
    ...word(TTL_SECONDS),
    ...word(data.length),
    ...data,
  ];
  return Uint8Array.from([
    ...bytes.subarray(0, 2),
    0x84 | recursionDesired,
    0x80 | rcode,
    ...word(1),
    ...word(records.length),
    ...word(0),
    ...word(0),
    ...bytes.subarray(HEADER_BYTES, end),
    ...Arr.flatMap(records, record),
  ]);
};

export type Names = ReadonlyMap<string, Endpoint>;

/** The containers of one network by name. A name wins over another container's alias. */
export const namesOf = (endpoints: ReadonlyArray<Endpoint>): Names =>
  new Map([
    ...Arr.flatMap(endpoints, (endpoint) =>
      Arr.map(endpoint.aliases, (alias) => [alias.toLowerCase(), endpoint] as const),
    ),
    ...Arr.map(endpoints, (endpoint) => [endpoint.name.toLowerCase(), endpoint] as const),
  ]);

/** `undefined` for a public name, which the host's resolvers answer. */
export const answer = (names: Names, query: Query) => {
  const name = Str.endsWith(LOCAL_SUFFIX)(query.name)
    ? query.name.slice(0, -LOCAL_SUFFIX.length)
    : query.name;
  const endpoint = names.get(name);
  if (endpoint !== undefined) {
    const address =
      query.type === TYPE.A ? endpoint.ipv4 : query.type === TYPE.AAAA ? endpoint.ipv6 : null;
    return respond(query, RCODE.success, address === null ? [] : [addressBytes(address)]);
  }
  const isPublic = name === query.name && (name === "" || name.includes("."));
  return isPublic ? undefined : respond(query, RCODE.noSuchName);
};

export const withId = (bytes: Uint8Array, id: Uint8Array) => {
  const copy = Uint8Array.from(bytes);
  copy.set(id.subarray(0, 2));
  return copy;
};

/** Whether `response` answers `query`, sent under `id`. */
export const isAnswer = (query: Query, id: Uint8Array, response: Uint8Array) => {
  const asked = readQuestion(response);
  return (
    ((response[2] ?? 0) & 0x80) !== 0 &&
    wordAt(response, 0) === wordAt(id, 0) &&
    asked?.name === query.name &&
    asked.type === query.type
  );
};

/** Over TCP, each message follows its length (RFC 1035, section 4.2.2). */
export const frame = (message: Uint8Array) =>
  Uint8Array.from([...word(message.length), ...message]);

export const takeFrame = (bytes: Uint8Array) => {
  const end = 2 + wordAt(bytes, 0);
  return bytes.length < end ? undefined : { message: bytes.slice(2, end), rest: bytes.slice(end) };
};
