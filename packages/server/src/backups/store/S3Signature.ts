import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import { type S3Credentials } from "./BackupDestination.ts";

export const EMPTY_SHA256 = Crypto.sha256Hex(new Uint8Array(0));

// SigV4 requires percent-encoding all non-RFC-3986-unreserved characters, including ! ' ( ) *.
export const uriEncode = (value: string, keepSlash = false) =>
  Arr.join(
    Arr.map(Str.split(value, keepSlash ? "/" : "\u0000"), (part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/gu,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    ),
    "/",
  );

const amzDate = (epochMillis: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMillis))
    .replace(/\.\d+Z$/u, "Z")
    .replaceAll(/[-:]/gu, "");

interface SignInput {
  readonly method: string;
  readonly host: string;
  /** Already URI-encoded path. */
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  /** Lowercase header names; `host`, `x-amz-date`, and `x-amz-content-sha256` are added automatically. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly region: string;
  readonly credentials: S3Credentials;
  readonly now: number;
}

const byName = (a: readonly [string, string], b: readonly [string, string]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;

export const canonicalQuery = (query: ReadonlyArray<readonly [string, string]>) =>
  Arr.join(
    Arr.map(
      Arr.sort(
        Arr.map(query, ([key, value]) => [uriEncode(key), uriEncode(value)] as const),
        byName,
      ),
      ([key, value]) => `${key}=${value}`,
    ),
    "&",
  );

export const sign = (input: SignInput): Readonly<Record<string, string>> => {
  const date = amzDate(input.now);
  const day = Str.slice(0, 8)(date);
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.host,
    "x-amz-content-sha256": input.payloadSha256,
    "x-amz-date": date,
  };
  const names = Arr.sort(Object.keys(headers), (a: string, b: string) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const canonicalHeaders = Arr.join(
    Arr.map(names, (name) => `${name}:${Str.trim(headers[name] ?? "")}\n`),
    "",
  );
  const signedHeaders = Arr.join(names, ";");
  const canonicalRequest = Arr.join(
    [
      input.method,
      input.path,
      canonicalQuery(input.query),
      canonicalHeaders,
      signedHeaders,
      input.payloadSha256,
    ],
    "\n",
  );
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = Arr.join(
    ["AWS4-HMAC-SHA256", date, scope, Crypto.sha256Hex(canonicalRequest)],
    "\n",
  );
  const secret = Redacted.value(input.credentials.secretAccessKey);
  const key = Crypto.hmacSha256(
    Crypto.hmacSha256(
      Crypto.hmacSha256(Crypto.hmacSha256(`AWS4${secret}`, day), input.region),
      "s3",
    ),
    "aws4_request",
  );
  const signature = Crypto.hmacSha256Hex(key, stringToSign);
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
};
