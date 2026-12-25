// oxlint-disable-next-line effecttsgo/node-builtin-import -- X.509 parsing and host matching have no Effect counterpart.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";

import { KiB, MiB, readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as Arr from "effect/Array";
import * as ByteSize from "effect/ByteSize";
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

interface Shape {
  /**
   * Replaces Caddy's entire config via `/load`. Caddy validates by provisioning: rejected configs
   * fail with `CaddyRejected` and keep the previous config serving; byte-identical configs are a
   * no-op. Redacted because the JSON embeds DNS credentials.
   */
  readonly load: (config: Redacted.Redacted<string>) => Effect.Effect<void, CaddyFailure>;
  /** Reads Caddy's active config from `/config/`; returns `None` when no config is loaded. */
  readonly running: Effect.Effect<Option.Option<Redacted.Redacted<string>>, CaddyFailure>;
  /**
   * Probes the TLS certificate served on loopback for `serverName`, falling back to the last
   * issuance error Caddy logged for `identifier`. Never fails.
   */
  readonly certificate: (identifier: string, serverName: string) => Effect.Effect<CertificateSeen>;
}

export class Caddy extends Context.Service<Caddy, Shape>()("alloco/domains/Caddy") {}

export interface CaddyOptions {
  /** Admin unix socket path kept in every pushed config's `admin.listen`. */
  readonly socketPath: string;
  /** Per-call timeout including response body read (`/load` waits for provisioning). */
  readonly timeout?: Duration.Duration;
  /** Path to Caddy's TLS issuance log; defaults to `Config.TLS_LOG`. */
  readonly tlsLog?: string;
  /** Loopback HTTPS port to probe; defaults to 443. */
  readonly httpsPort?: number | undefined;
}

/** Placeholder host required by HTTP client URLs; Caddy ignores the Host header on unix sockets. */
const BASE = "http://caddy";
const MAX_ANSWER_BYTES = 64 * KiB;
const MAX_CONFIG_BYTES = 16 * MiB;
/** Tail window matching Caddy's 1 MiB TLS log roll size. */
const TLS_LOG_TAIL = MiB;
const HANDSHAKE_TIMEOUT = Duration.seconds(5);

/** Caddy admin API error payload (`{"error": "..."}`). */
const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const refusalOf = Effect.fnUntraced(function* (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
) {
  const body = yield* readText(response, MAX_ANSWER_BYTES).pipe(Effect.orElseSucceed(() => ""));
  const detail = yield* decodeRefusal(body).pipe(
    Effect.map((refusal) => refusal.error),
    Effect.orElseSucceed(() => (body === "" ? `HTTP ${response.status}` : body)),
  );
  return response.status < 500
    ? CaddyRejected.make({ operation, status: response.status, detail })
    : CaddyError.make({ operation, status: response.status, detail });
});

const LogLine = Schema.Struct({
  level: Schema.optionalKey(Schema.String),
  msg: Schema.optionalKey(Schema.String),
  identifier: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
const decodeLogLine = Schema.decodeUnknownOption(Schema.fromJsonString(LogLine));

/**
 * Extracts the latest unresolved certmagic issuance error for `identifier` from Caddy JSON logs
 * (cleared on `"obtained successfully"`).
 */
export const lastIssuanceFailure = (
  lines: ReadonlyArray<string>,
  identifier: string,
): string | undefined => {
  let failure: string | undefined;
  for (const line of lines) {
    if (!Str.includes(identifier)(line)) continue;
    const parsed = decodeLogLine(line);
    if (Option.isNone(parsed) || parsed.value.identifier !== identifier) continue;
    const { error, msg } = parsed.value;
    // certmagic logs "certificate obtained successfully", and "renewed successfully" on renewal.
    if (msg !== undefined && /(obtained|renewed) successfully/u.test(msg)) failure = undefined;
    else if (error !== undefined && error !== "") failure = error;
  }
  return failure;
};

const tailOf = (fs: FileSystem.FileSystem, file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, { flag: "r" });
      const info = yield* handle.stat;
      const size = ByteSize.toBigInt(info.size);
      const length = size < BigInt(TLS_LOG_TAIL) ? size : BigInt(TLS_LOG_TAIL);
      const bytes = yield* handle.readAlloc(Number(length), { position: size - length });
      const lines = Str.split(
        new TextDecoder().decode(Option.getOrElse(bytes, () => new Uint8Array())),
        "\n",
      );
      // Drop the first line when seeking mid-file because it may be truncated.
      return length < size ? Arr.drop(lines, 1) : lines;
    }),
  ).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

const presented = (port: number, serverName: string) =>
  Effect.callback<Option.Option<NodeCrypto.X509Certificate>>((resume) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port,
      servername: serverName,
      // Inspect the served leaf certificate without requiring a public CA chain.
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    const none = () => {
      socket.destroy();
      resume(Effect.succeedNone);
    };
    socket.setTimeout(Duration.toMillis(HANDSHAKE_TIMEOUT), none);
    socket.once("error", none);
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate().raw;
      socket.destroy();
      resume(
        Effect.succeed(
          raw === undefined ? Option.none() : Option.some(new NodeCrypto.X509Certificate(raw)),
        ),
      );
    });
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

  const load: Shape["load"] = (config) =>
    call(
      "load",
      HttpClientRequest.post("/load").pipe(
        HttpClientRequest.bodyText(Redacted.value(config), "application/json"),
      ),
      MAX_ANSWER_BYTES,
      () => undefined,
    );

  // Caddy returns literal `null` when no config is loaded.
  const running: Shape["running"] = call(
    "read",
    HttpClientRequest.get("/config/"),
    MAX_CONFIG_BYTES,
    (body) => {
      const trimmed = Str.trim(body);
      return trimmed === "" || trimmed === "null"
        ? Option.none<Redacted.Redacted<string>>()
        : Option.some(Redacted.make(body));
    },
  );

  const certificate: Shape["certificate"] = Effect.fn("Caddy.certificate")(
    function* (identifier, serverName) {
      const served = yield* presented(httpsPort, serverName);
      const now = yield* Clock.currentTimeMillis;
      // A valid certificate served settles it: only a missing or stale one needs the log's reason.
      const seen = verdictOf(served, serverName, undefined, now);
      if (seen.state === "active") return seen;
      const lines = yield* tailOf(fs, tlsLog);
      return verdictOf(served, serverName, lastIssuanceFailure(lines, identifier), now);
    },
  );

  return Caddy.of({ load, running, certificate });
});

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const verdictOf = (
  served: Option.Option<NodeCrypto.X509Certificate>,
  serverName: string,
  failure: string | undefined,
  now: number,
): CertificateSeen => {
  if (Option.isSome(served) && served.value.checkHost(serverName) !== undefined) {
    const notAfter = served.value.validToDate.getTime();
    const notBefore = served.value.validFromDate.getTime();
    const outside =
      now < notBefore
        ? `is valid only from ${isoOf(notBefore)}`
        : now >= notAfter
          ? `expired at ${isoOf(notAfter)}`
          : undefined;
    if (outside === undefined) return { state: "active", notAfter, issuer: served.value.issuer };
    return {
      state: "failed",
      reason: `the certificate served ${outside}${failure === undefined ? "" : `: ${failure}`}`,
    };
  }
  return failure === undefined ? { state: "pending" } : { state: "failed", reason: failure };
};

/** Built fresh so the admin socket's agent is never shared with other HTTP clients. */
export const layer = (options: CaddyOptions) =>
  Layer.effect(Caddy, make(options)).pipe(
    Layer.provide(Layer.fresh(BunHttpClient.layerOptions({ unix: options.socketPath }))),
  );
