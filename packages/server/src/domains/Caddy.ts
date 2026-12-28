// oxlint-disable-next-line effecttsgo/node-builtin-import -- X.509 parsing and host matching have no Effect counterpart.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";

import { KiB, MiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as GatewayConfig from "./CaddyConfig.ts";
import { CaddyError, type CaddyFailure, CaddyOffline, CaddyRejected } from "./DomainErrors.ts";
import * as GatewayPorts from "./GatewayPorts.ts";

export type CertificateSeen =
  | {
      readonly state: "active";
      readonly notAfter: number;
      readonly issuer: string;
    }
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly reason: string };

export interface CaddyOptions {
  readonly socketPath: string;
  /** Bounds each call; a load answers once Caddy runs the config. */
  readonly timeout?: Duration.Duration;
  readonly tlsLog?: string;
  readonly httpsPort?: number | undefined;
}

/** Placeholder host required by HTTP client URLs; Caddy ignores the Host header on unix sockets. */
const BASE = "http://caddy";
const MAX_ANSWER_BYTES = 64 * KiB;
const MAX_CONFIG_BYTES = 16 * MiB;
const HANDSHAKE_TIMEOUT = Duration.seconds(5);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const refusalOf = Effect.fnUntraced(function* (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
) {
  const { status } = response;
  const body = yield* Effect.orElseSucceed(readText(response, MAX_ANSWER_BYTES), () => "");
  const refusal = decodeRefusal(body);
  const detail = Option.isSome(refusal)
    ? refusal.value.error
    : body === ""
      ? `HTTP ${status}`
      : body;
  return status < 500
    ? CaddyRejected.make({ operation, status, detail })
    : CaddyError.make({ operation, status, detail });
});

const decodeBouncer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ DecisionStorePopulated: Schema.Boolean })),
);

const decodeLogLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      msg: Schema.optionalKey(Schema.String),
      identifier: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.String),
    }),
  ),
);

/** The last error Caddy logged for `identifier`'s certificate, unless it got one since. */
const lastIssuanceFailure = (log: string, identifier: string) => {
  let failure: string | undefined;
  for (const line of Str.split(log, "\n")) {
    if (!line.includes(identifier)) continue;
    const entry = Option.getOrUndefined(decodeLogLine(line));
    if (entry?.identifier !== identifier) continue;
    if (/(obtained|renewed) successfully/u.test(entry.msg ?? "")) failure = undefined;
    else if (entry.error !== undefined && entry.error !== "") failure = entry.error;
  }
  return failure;
};

/** The certificate Caddy serves for `serverName`, whoever signed it. */
const presented = (port: number, serverName: string) =>
  Effect.callback<NodeCrypto.X509Certificate | undefined>((resume) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port,
      servername: serverName,
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    const answer = (raw?: Buffer) => {
      socket.destroy();
      resume(Effect.succeed(raw === undefined ? undefined : new NodeCrypto.X509Certificate(raw)));
    };
    socket.setTimeout(Duration.toMillis(HANDSHAKE_TIMEOUT), () => answer());
    socket.once("error", () => answer());
    socket.once("secureConnect", () => answer(socket.getPeerCertificate().raw));
    return Effect.sync(() => socket.destroy());
  });

const make = Effect.fn("Caddy.make")(function* (options: CaddyOptions) {
  const fs = yield* FileSystem.FileSystem;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(BASE)),
  );
  const timeout = options.timeout ?? Duration.seconds(30);
  const tlsLog = options.tlsLog ?? GatewayConfig.TLS_LOG;
  const httpsPort = options.httpsPort ?? GatewayPorts.DEFAULT.httpsPort;

  const call = <A>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    maxBytes: number,
    answer: (body: string) => A,
  ): Effect.Effect<A, CaddyFailure> =>
    TxScope.assertOutsideWriteTx(`Caddy.${operation}`).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const response = yield* client
            .execute(request)
            .pipe(Effect.mapError((cause) => CaddyOffline.make({ operation, cause })));
          if (response.status >= 400) return yield* yield* refusalOf(operation, response);
          const body = yield* readText(response, maxBytes).pipe(
            Effect.catchTags({
              BodyTooLarge: (error) => CaddyError.make({ operation, detail: error.message }),
              HttpClientError: (error) => CaddyOffline.make({ operation, cause: error }),
            }),
          );
          return answer(body);
        }),
      ),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            CaddyOffline.make({ operation, cause: `no answer in ${Duration.format(timeout)}` }),
          ),
      }),
      Effect.scoped,
    );

  return {
    /** Replaces the whole config. Caddy keeps the one it runs when it refuses this one. */
    load: (config: Redacted.Redacted<string>) =>
      call(
        "load",
        HttpClientRequest.post("/load").pipe(
          HttpClientRequest.bodyText(Redacted.value(config), "application/json"),
        ),
        MAX_ANSWER_BYTES,
        () => undefined,
      ),
    /** The config Caddy runs, if any: it answers `null` without one. */
    running: call("read", HttpClientRequest.get("/config/"), MAX_CONFIG_BYTES, (body) =>
      ["", "null"].includes(Str.trim(body)) ? Option.none() : Option.some(Redacted.make(body)),
    ),
    /** Whether the CrowdSec module has pulled its bans since the last load: until then all get in. */
    hasBans: call("crowdsec", HttpClientRequest.post("/crowdsec/info"), MAX_ANSWER_BYTES, (body) =>
      Option.exists(decodeBouncer(body), (bouncer) => bouncer.DecisionStorePopulated),
    ),
    /** The certificate served for `serverName`, else why Caddy has none for `identifier`. */
    certificate: Effect.fn("Caddy.certificate")(function* (identifier: string, serverName: string) {
      const served = yield* presented(httpsPort, serverName);
      const now = yield* Clock.currentTimeMillis;
      const seen = verdictOf(served, serverName, now);
      if (seen.state === "active") return seen;
      // Caddy rolls this log at 1 MiB.
      const log = yield* Effect.orElseSucceed(fs.readFileString(tlsLog), () => "");
      const failure = lastIssuanceFailure(log, identifier);
      if (failure === undefined) return seen;
      const reason = seen.state === "failed" ? `${seen.reason}: ${failure}` : failure;
      return { state: "failed", reason } satisfies CertificateSeen;
    }),
  };
});

export class Caddy extends Context.Service<Caddy>()("alloco/domains/Caddy", { make }) {}

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const verdictOf = (
  served: NodeCrypto.X509Certificate | undefined,
  serverName: string,
  now: number,
): CertificateSeen => {
  if (served?.checkHost(serverName) === undefined) return { state: "pending" };
  const notBefore = served.validFromDate.getTime();
  const notAfter = served.validToDate.getTime();
  if (now >= notBefore && now < notAfter) {
    return { state: "active", notAfter, issuer: served.issuer };
  }
  const outside =
    now < notBefore ? `is valid only from ${isoOf(notBefore)}` : `expired at ${isoOf(notAfter)}`;
  return { state: "failed", reason: `the certificate served ${outside}` };
};

/** The client reaches Caddy through its socket, so it is not shared. */
export const layer = (options: CaddyOptions) =>
  Layer.effect(Caddy, make(options)).pipe(
    Layer.provide(Layer.fresh(BunHttpClient.layerOptions({ unix: options.socketPath }))),
  );
