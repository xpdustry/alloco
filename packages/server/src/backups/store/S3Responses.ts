import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { type ObjectInfo } from "./BackupDestination.ts";

/** Extracts `Code: Message` from an S3 `<Error>` XML body, ignoring non-S3 response bodies. */
export const s3ErrorOf = (body: string) => {
  if (!Str.includes("<Error>")(body)) return undefined;
  const field = (name: string) => {
    const found = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(body)?.[1];
    const text = found === undefined ? "" : Str.trim(decodeXml(found)).slice(0, 256);
    return text === "" ? [] : [text];
  };
  const parts = [...field("Code"), ...field("Message")];
  return parts.length === 0 ? "an S3 error with no code" : Arr.join(parts, ": ");
};

export interface Pending {
  readonly key: string;
  readonly id: string;
  readonly initiated: number | undefined;
}

export const parseUploads = (body: string) => {
  const uploads = Arr.map([...body.matchAll(/<Upload>([\s\S]*?)<\/Upload>/gu)], (match) => {
    const entry = match[1] ?? "";
    const said = /<Initiated>([^<]*)<\/Initiated>/u.exec(entry)?.[1];
    const initiated = Option.getOrUndefined(
      Option.map(
        Option.flatMap(Option.fromNullishOr(said), (text) => DateTime.make(text)),
        DateTime.toEpochMillis,
      ),
    );
    const pending: Pending = {
      key: decodeXml(/<Key>([^<]*)<\/Key>/u.exec(entry)?.[1] ?? ""),
      id: decodeXml(/<UploadId>([^<]*)<\/UploadId>/u.exec(entry)?.[1] ?? ""),
      initiated,
    };
    return pending;
  });
  const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(body);
  const key = /<NextKeyMarker>([^<]*)<\/NextKeyMarker>/u.exec(body)?.[1];
  const upload = /<NextUploadIdMarker>([^<]*)<\/NextUploadIdMarker>/u.exec(body)?.[1];
  return {
    uploads: Arr.filter(uploads, (pending) => pending.key !== "" && pending.id !== ""),
    next:
      truncated && key !== undefined && upload !== undefined
        ? { key: decodeXml(key), upload: decodeXml(upload) }
        : undefined,
  };
};

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** XML's named and numeric character references, in one pass so `&amp;#34;` stays `&#34;`. */
const decodeXml = (value: string) =>
  value.replaceAll(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|(lt|gt|quot|apos|amp));/giu,
    (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_ENTITIES[name] ?? whole;
      const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10_ffff ? String.fromCodePoint(code) : whole;
    },
  );

export const xmlField = (body: string, name: string) => {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(body)?.[1];
  return found === undefined ? undefined : decodeXml(found);
};

export const parseListing = (body: string, prefixLength: number) => {
  const objects = Arr.map([...body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)], (match) => {
    const entry = match[1] ?? "";
    const key = decodeXml(/<Key>([^<]*)<\/Key>/u.exec(entry)?.[1] ?? "");
    const info: ObjectInfo = {
      key: Str.slice(prefixLength)(key),
      bytes: Number(/<Size>(\d+)<\/Size>/u.exec(entry)?.[1] ?? "0"),
    };
    return info;
  });
  const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(body);
  const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u.exec(body)?.[1];
  return { objects, next: truncated && next !== undefined ? decodeXml(next) : undefined };
};
