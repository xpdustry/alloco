import { KiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CloudflareDnsError } from "./DomainErrors.ts";

export type RecordType = "A" | "AAAA" | "TXT";

/** A record as alloco writes it. */
export interface RecordInput {
  readonly type: RecordType;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
  readonly comment: string;
}

/** A record as Cloudflare holds it, read by id. */
export interface LiveRecord {
  readonly comment: string | null;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
}

/** A record as Cloudflare lists it. */
export interface FoundRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly comment: string | null;
}

/** A zone as Cloudflare holds it. Only an `active` one is delegated to Cloudflare: anyone may add any name as a `pending` zone. */
interface ZoneState {
  readonly id: string;
  readonly status: string;
}

interface Shape {
  /** Resolves the zone's id; needs `Zone:Read`. Fails with status 404 when the token sees no such zone. */
  readonly findZone: (
    token: Redacted.Redacted<string>,
    zone: string,
  ) => Effect.Effect<string, CloudflareDnsError>;
  /** Like `findZone`, with the zone's status. */
  readonly readZone: (
    token: Redacted.Redacted<string>,
    zone: string,
  ) => Effect.Effect<ZoneState, CloudflareDnsError>;
  /** Lists every record named exactly `name`, of any type. */
  readonly listRecords: (
    token: Redacted.Redacted<string>,
    zoneId: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<FoundRecord>, CloudflareDnsError>;
  /** Reads one record by ID. Fails with status 404 when the record does not exist in the zone. */
  readonly readRecord: (
    token: Redacted.Redacted<string>,
    zoneId: string,
    id: string,
  ) => Effect.Effect<LiveRecord, CloudflareDnsError>;
  readonly createRecord: (
    token: Redacted.Redacted<string>,
    zoneId: string,
    record: RecordInput,
  ) => Effect.Effect<string, CloudflareDnsError>;
  readonly updateRecord: (
    token: Redacted.Redacted<string>,
    zoneId: string,
    id: string,
    record: RecordInput,
  ) => Effect.Effect<void, CloudflareDnsError>;
  readonly deleteRecord: (
    token: Redacted.Redacted<string>,
    zoneId: string,
    id: string,
  ) => Effect.Effect<void, CloudflareDnsError>;
}

export class CloudflareDns extends Context.Service<CloudflareDns, Shape>()(
  "alloco/domains/CloudflareDns",
) {}

const BASE_URL = "https://api.cloudflare.com/client/v4";
const MAX_BODY_BYTES = 256 * KiB;
/** Cloudflare's `ttl: 1` means automatic. */
const AUTOMATIC_TTL = 1;

const Message = Schema.Struct({ code: Schema.Finite, message: Schema.String });

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.Array(Message),
  result: Schema.optionalKey(Schema.Unknown),
  result_info: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ total_pages: Schema.optionalKey(Schema.Int) })),
  ),
});

const Zones = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    status: Schema.optionalKey(Schema.String),
  }),
);
const Records = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    name: Schema.String,
    comment: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const Live = Schema.Struct({
  comment: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.String,
  name: Schema.String,
  content: Schema.optionalKey(Schema.String),
  proxied: Schema.optionalKey(Schema.Boolean),
});
const Created = Schema.Struct({ id: Schema.String });

const decodeEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(Envelope));

/** The JSON body Cloudflare takes for `record`. */
const bodyOf = (record: RecordInput) => ({
  type: record.type,
  name: record.name,
  content: record.content,
  ttl: AUTOMATIC_TTL,
  proxied: record.proxied,
  comment: record.comment,
});

export interface CloudflareDnsOptions {
  readonly baseUrl?: string;
  readonly timeout?: Duration.Duration;
}

const make = Effect.fn("CloudflareDns.make")(function* (options: CloudflareDnsOptions) {
  const client = yield* HttpClient.HttpClient;
  const base = options.baseUrl ?? BASE_URL;
  const timeout = options.timeout ?? Duration.seconds(15);

  const call = <A, I>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    result: Schema.Codec<A, I>,
    onPages?: (total: number) => void,
  ): Effect.Effect<A, CloudflareDnsError> => {
    const failed = (detail: string, status?: number) =>
      CloudflareDnsError.make({ operation, detail, ...(status === undefined ? {} : { status }) });
    const decodeResult = Schema.decodeUnknownEffect(result);
    return Effect.gen(function* () {
      yield* TxScope.assertOutsideWriteTx(`CloudflareDns.${operation}`);
      const response = yield* client.execute(request);
      const text = yield* readText(response, MAX_BODY_BYTES);
      const envelope = yield* decodeEnvelope(text).pipe(
        Effect.mapError(() => failed(`HTTP ${response.status} with an unreadable answer`)),
      );
      if (response.status >= 300 || !envelope.success) {
        const said = envelope.errors.map((error) => `${error.message} (${error.code})`).join("; ");
        return yield* failed(said === "" ? `HTTP ${response.status}` : said, response.status);
      }
      const pages = envelope.result_info?.total_pages;
      if (pages !== undefined) onPages?.(pages);
      return yield* decodeResult(envelope.result).pipe(
        Effect.mapError(() => failed("Cloudflare answered with an unexpected result")),
      );
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        BodyTooLarge: (error) => Effect.fail(failed(error.message)),
        HttpClientError: (error) => Effect.fail(failed(error.message)),
      }),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(failed(`no answer in ${Duration.format(timeout)}`)),
      }),
    );
  };

  const recordsUrl = (zoneId: string) => `${base}/zones/${encodeURIComponent(zoneId)}/dns_records`;
  const recordUrl = (zoneId: string, id: string) =>
    `${recordsUrl(zoneId)}/${encodeURIComponent(id)}`;

  const readZone: Shape["readZone"] = (token, zone) =>
    Effect.flatMap(
      call(
        "findZone",
        HttpClientRequest.get(`${base}/zones`).pipe(
          HttpClientRequest.setUrlParams({ name: zone, per_page: "5" }),
          HttpClientRequest.bearerToken(token),
        ),
        Zones,
      ),
      (zones) => {
        const found = zones.find((candidate) => candidate.name === zone);
        return found === undefined
          ? Effect.fail(
              CloudflareDnsError.make({
                operation: "findZone",
                status: 404,
                detail: `the token sees no zone named ${zone}`,
              }),
            )
          : Effect.succeed({ id: found.id, status: found.status ?? "unknown" });
      },
    );

  const findZone: Shape["findZone"] = (token, zone) =>
    Effect.map(readZone(token, zone), (found) => found.id);

  const listRecords: Shape["listRecords"] = Effect.fn("CloudflareDns.listRecords")(
    function* (token, zoneId, name) {
      const found: FoundRecord[] = [];
      let pages: number | undefined;
      for (let page = 1; pages === undefined || page <= pages; page++) {
        const records = yield* call(
          "listRecords",
          HttpClientRequest.get(recordsUrl(zoneId)).pipe(
            HttpClientRequest.setUrlParams({
              "name.exact": name,
              per_page: "100",
              page: String(page),
            }),
            HttpClientRequest.bearerToken(token),
          ),
          Records,
          (total) => {
            pages = total;
          },
        );
        for (const record of records) found.push({ ...record, comment: record.comment ?? null });
        if (pages === undefined && records.length < 100) break;
      }
      return found;
    },
  );

  const readRecord: Shape["readRecord"] = (token, zoneId, id) =>
    Effect.map(
      call(
        "readRecord",
        HttpClientRequest.get(recordUrl(zoneId, id)).pipe(HttpClientRequest.bearerToken(token)),
        Live,
      ),
      (record) => ({
        type: record.type,
        name: record.name,
        comment: record.comment ?? null,
        content: record.content ?? "",
        proxied: record.proxied ?? false,
      }),
    );

  const createRecord: Shape["createRecord"] = (token, zoneId, record) =>
    Effect.map(
      call(
        "createRecord",
        HttpClientRequest.post(recordsUrl(zoneId)).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe(bodyOf(record)),
        ),
        Created,
      ),
      (created) => created.id,
    );

  const updateRecord: Shape["updateRecord"] = (token, zoneId, id, record) =>
    Effect.asVoid(
      call(
        "updateRecord",
        HttpClientRequest.patch(recordUrl(zoneId, id)).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe(bodyOf(record)),
        ),
        Schema.Unknown,
      ),
    );

  const deleteRecord: Shape["deleteRecord"] = (token, zoneId, id) =>
    Effect.asVoid(
      call(
        "deleteRecord",
        HttpClientRequest.make("DELETE")(recordUrl(zoneId, id)).pipe(
          HttpClientRequest.bearerToken(token),
        ),
        Schema.Unknown,
      ),
    );

  return CloudflareDns.of({
    findZone,
    readZone,
    listRecords,
    readRecord,
    createRecord,
    updateRecord,
    deleteRecord,
  });
});

export const layer = (options: CloudflareDnsOptions = {}) =>
  Layer.effect(CloudflareDns, make(options));
