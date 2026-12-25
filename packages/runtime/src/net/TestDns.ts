import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import * as DnsWire from "./DnsWire.ts";

const encoder = new TextEncoder();
const text = new TextDecoder();

const labelBytes = (label: string) => {
  const bytes = encoder.encode(label);
  return [bytes.length, ...bytes];
};

const nameBytes = (name: string) => [
  ...Arr.flatMap(name === "" ? [] : name.split("."), labelBytes),
  0,
];

const OPT = [0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0];

export const queryBytes = (name: string, type: number, edns = false, id = 0x1234) =>
  Uint8Array.from([
    id >> 8,
    id & 0xff,
    1,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    edns ? 1 : 0,
    ...nameBytes(name),
    type >> 8,
    type & 0xff,
    0,
    1,
    ...(edns ? OPT : []),
  ]);

export const query = (name: string, type: number, edns = false) =>
  Result.getOrThrow(DnsWire.readQuery(queryBytes(name, type, edns)));

interface Read {
  readonly name: string;
  readonly end: number;
}

const readName = (bytes: Uint8Array, start: number): Read => {
  const length = bytes[start] ?? 0;
  if (length === 0) return { name: "", end: start + 1 };
  if (length >= 0xc0) {
    const target = ((length & 0x3f) << 8) | (bytes[start + 1] ?? 0);
    return { name: readName(bytes, target).name, end: start + 2 };
  }
  const label = text.decode(bytes.subarray(start + 1, start + 1 + length));
  const rest = readName(bytes, start + 1 + length);
  return { name: rest.name === "" ? label : `${label}.${rest.name}`, end: rest.end };
};

const wordAt = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

const dataText = (bytes: Uint8Array, type: number, at: number, length: number) => {
  if (type === DnsWire.Type.A) return bytes.subarray(at, at + length).join(".");
  if (type === DnsWire.Type.AAAA) {
    return Arr.join(
      Arr.map(Arr.range(0, 7), (index) => wordAt(bytes, at + index * 2).toString(16)),
      ":",
    );
  }
  return type === DnsWire.Type.CNAME || type === DnsWire.Type.PTR
    ? readName(bytes, at).name
    : `${length} bytes`;
};

const typeName = (type: number) =>
  Object.entries(DnsWire.Type).find(([, value]) => value === type)?.[0] ?? String(type);

/** The response code, then one `owner TYPE data` line per answer. */
export const describe = (response: Uint8Array): ReadonlyArray<string> => {
  const rcode = (response[3] ?? 0) & 0x0f;
  const code = Object.entries(DnsWire.Rcode).find(([, value]) => value === rcode)?.[0];
  const lines = [code ?? String(rcode)];
  if (response.length <= 12) return lines;
  let at = readName(response, 12).end + 4;
  for (let left = wordAt(response, 6); left > 0; left -= 1) {
    const owner = readName(response, at);
    const type = wordAt(response, owner.end);
    const length = wordAt(response, owner.end + 8);
    const data = owner.end + 10;
    lines.push(`${owner.name} ${typeName(type)} ${dataText(response, type, data, length)}`);
    at = data + length;
  }
  return lines;
};
