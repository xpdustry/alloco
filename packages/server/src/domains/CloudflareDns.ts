import { MiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CloudflareDnsError } from "./DomainErrors.ts";

const BASE_URL = "https://api.cloudflare.com/client/v4";
const TIMEOUT = Duration.seconds(15);
const PER_PAGE = 500;
/** Cloudflare's `ttl: 1` means automatic. */
const AUTOMATIC_TTL = 1;

const Zone = Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.String });

const FoundRecord = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  name: Schema.String,
  content: Schema.optionalKey(Schema.String),
  proxied: Schema.optionalKey(Schema.Boolean),
  comment: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
/** A record as Cloudflare lists it. */
export type FoundRecord = typeof FoundRecord.Type;

/** A record as Alloco writes it. */
export interface RecordInput {
  readonly type: "A" | "AAAA" | "TXT";
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
  readonly comment: string;
}

const decodeAnswer = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      errors: Schema.Array(Schema.Struct({ code: Schema.Finite, message: Schema.String })),
      result: Schema.optionalKey(Schema.Unknown),
      result_info: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ total_pages: Schema.optionalKey(Schema.Int) })),
      ),
    }),
  ),
);

type Token = Redacted.Redacted<string>;

export interface CloudflareDnsOptions {
  readonly baseUrl?: string;
}

const make = Effect.fn("CloudflareDns.make")(function* (options: CloudflareDnsOptions = {}) {
  const client = yield* HttpClient.HttpClient;
  const zones = `${options.baseUrl ?? BASE_URL}/zones`;
  const recordsOf = (zoneId: string) => `${zones}/${encodeURIComponent(zoneId)}/dns_records`;
  const recordOf = (zoneId: string, id: string) => `${recordsOf(zoneId)}/${encodeURIComponent(id)}`;

  const call = <A, I>(
    operation: string,
    token: Token,
    request: HttpClientRequest.HttpClientRequest,
    result: Schema.Codec<A, I>,
  ) => {
    const failed = (detail: string, status?: number) =>
      CloudflareDnsError.make({ operation, detail, ...(status === undefined ? {} : { status }) });
    return Effect.gen(function* () {
      yield* TxScope.assertOutsideWriteTx(`CloudflareDns.${operation}`);
      const decodeResult = Schema.decodeUnknownEffect(result);
      const response = yield* client.execute(HttpClientRequest.bearerToken(request, token));
      const { status } = response;
      const text = yield* readText(response, 4 * MiB);
      const answer = yield* decodeAnswer(text).pipe(
        Effect.mapError(() => failed(`HTTP ${status} with an unreadable answer`)),
      );
      if (status >= 300 || !answer.success) {
        const said = answer.errors.map(({ message, code }) => `${message} (${code})`).join("; ");
        return yield* failed(said === "" ? `HTTP ${status}` : said, status);
      }
      const decoded = yield* decodeResult(answer.result).pipe(
        Effect.mapError(() => failed("Cloudflare answered with an unexpected result")),
      );
      return { result: decoded, pages: answer.result_info?.total_pages ?? 1 };
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        BodyTooLarge: (error) => Effect.fail(failed(error.message)),
        HttpClientError: (error) => Effect.fail(failed(error.message)),
      }),
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.fail(failed(`no answer in ${Duration.format(TIMEOUT)}`)),
      }),
    );
  };

  /**
   * The zone's ID and status; needs `Zone:Read`. Anyone may add any name as a `pending` zone: only
   * an `active` one is delegated to Cloudflare. Fails with 404 when the token sees no such zone.
   */
  const readZone = Effect.fn("CloudflareDns.readZone")(function* (token: Token, name: string) {
    const operation = "findZone";
    const request = HttpClientRequest.get(zones, { urlParams: { name, per_page: 5 } });
    const { result } = yield* call(operation, token, request, Schema.Array(Zone));
    const zone = result.find((candidate) => candidate.name === name);
    if (zone !== undefined) return zone;
    const detail = `the token sees no zone named ${name}`;
    return yield* CloudflareDnsError.make({ operation, status: 404, detail });
  });

  const listRecords = Effect.fn("CloudflareDns.listRecords")(function* (
    token: Token,
    zoneId: string,
  ) {
    const found: Array<FoundRecord> = [];
    let last = 1;
    for (let page = 1; page <= last; page++) {
      const urlParams = { per_page: PER_PAGE, page };
      const request = HttpClientRequest.get(recordsOf(zoneId), { urlParams });
      const { result, pages } = yield* call(
        "listRecords",
        token,
        request,
        Schema.Array(FoundRecord),
      );
      found.push(...result);
      last = pages;
    }
    return found;
  });

  const createRecord = (token: Token, zoneId: string, record: RecordInput) =>
    call(
      "createRecord",
      token,
      HttpClientRequest.post(recordsOf(zoneId)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ ...record, ttl: AUTOMATIC_TTL }),
      ),
      FoundRecord,
    ).pipe(Effect.map(({ result }) => result));

  const updateRecord = (token: Token, zoneId: string, id: string, record: RecordInput) =>
    call(
      "updateRecord",
      token,
      HttpClientRequest.patch(recordOf(zoneId, id)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ ...record, ttl: AUTOMATIC_TTL }),
      ),
      FoundRecord,
    ).pipe(Effect.map(({ result }) => result));

  const deleteRecord = (token: Token, zoneId: string, id: string) =>
    Effect.asVoid(
      call("deleteRecord", token, HttpClientRequest.delete(recordOf(zoneId, id)), Schema.Unknown),
    );

  return { readZone, listRecords, createRecord, updateRecord, deleteRecord };
});

export class CloudflareDns extends Context.Service<CloudflareDns>()(
  "alloco/domains/CloudflareDns",
  { make },
) {}

export const layer = (options: CloudflareDnsOptions = {}) =>
  Layer.effect(CloudflareDns, make(options));
