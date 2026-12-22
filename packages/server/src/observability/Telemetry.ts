/** Optional OTLP/HTTP JSON exporter for spans, metrics, and logs. Preserves existing stdout and file loggers. */
import * as Arr from "effect/Array";
import type * as Duration from "effect/Duration";
import type { HttpClient } from "effect/http";
import * as UrlParams from "effect/http/UrlParams";
import * as Layer from "effect/Layer";
import type * as LogLevel from "effect/LogLevel";
import * as Otlp from "effect/observability/Otlp";
import type * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as LiveLevel from "./LiveLevel.ts";
import * as TraceBudget from "./TraceBudget.ts";

export type Headers = Readonly<Record<string, string>>;

export interface Options {
  /** Collector base URL; `/v1/traces`, `/v1/metrics`, and `/v1/logs` are appended. */
  readonly baseUrl: string;
  /** Headers sent with every export (may contain credentials; never logged). */
  readonly headers?: Redacted.Redacted<Headers> | undefined;
  readonly serviceVersion: string;
  /**
   * Exported as `service.instance.id`, which Prometheus stores as `instance`: without it, two nodes
   * write the same series. It must outlive restarts, so that they continue the node's series.
   */
  readonly instanceId: string;
  /** Exported as `host.name`, for people to tell nodes apart. */
  readonly nodeName: string;
  readonly exportInterval?: Duration.Input | undefined;
  /** The node's minimum log level as it changes: exported log lines are gated by it too. */
  readonly level?: (() => LogLevel.LogLevel) | undefined;
}

/** Parses comma-separated `Key=Value` pairs. Values may contain `=`; errors report only the pair index to avoid leaking secrets. */
export const parseHeaders = (text: string): Result.Result<Headers, string> => {
  const pairs = Arr.filter(Arr.map(Str.split(text, ","), Str.trim), Str.isNonEmpty);
  const headers: Record<string, string> = {};
  for (const [index, pair] of pairs.entries()) {
    const at = pair.indexOf("=");
    const key = at < 0 ? "" : Str.trim(pair.slice(0, at));
    if (key === "") return Result.fail(`pair ${index + 1} is not Key=Value`);
    headers[key] = Str.trim(pair.slice(at + 1));
  }
  return Result.succeed(headers);
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

const isControl = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if ((code < 32 && code !== 9) || code === 127) return true;
  }
  return false;
};

/**
 * `parseHeaders`, also refusing what `fetch` would: a name that is not an HTTP token, a value
 * holding control characters. Errors name only the pair's index, never what it holds.
 */
export const parseHeadersStrictly = (text: string): Result.Result<Headers, string> =>
  Result.flatMap(parseHeaders(text), (headers) => {
    const entries = Object.entries(headers);
    if (entries.length === 0) return Result.fail("no Key=Value pair");
    for (const [index, [key, value]] of entries.entries()) {
      if (!HEADER_NAME.test(key)) return Result.fail(`pair ${index + 1} has no valid header name`);
      if (isControl(value)) return Result.fail(`pair ${index + 1} holds a control character`);
    }
    return Result.succeed(headers);
  });

/** Why `text` is no OTLP collector URL, never echoing it: it may hold credentials. */
export const endpointProblem = (text: string): string | undefined => {
  if (!URL.canParse(text)) return "is not a URL";
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return "must be http:// or https://";
  if (url.username !== "" || url.password !== "") {
    return "must not hold credentials: send them as OTLP headers";
  }
  // `/v1/traces` and the rest are appended to it, and a query could carry a token into logs.
  if (text.includes("?") || text.includes("#")) {
    return "must not hold a query or fragment: send credentials as OTLP headers";
  }
  return undefined;
};

/** Query parameters carrying a one-time code, a token or a signature: never exported or logged as given. */
export const SECRET_QUERY_PARAMS: ReadonlyArray<string> = [
  ...Arr.filter(UrlParams.CurrentRedactedNames.defaultValue(), Predicate.isString),
  "code",
  "token",
  "secret",
  "password",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "client_secret",
  "jwt",
  "key",
  "session_id",
];

export const layer = (
  options: Options,
): Layer.Layer<OtlpExporter.Flusher, never, HttpClient.HttpClient> => {
  const exporter = Layer.merge(
    Otlp.layer({
      baseUrl: options.baseUrl,
      ...(options.headers === undefined ? {} : { headers: Redacted.value(options.headers) }),
      resource: {
        serviceName: "alloco",
        serviceVersion: options.serviceVersion,
        attributes: {
          "service.instance.id": options.instanceId,
          "host.name": options.nodeName,
        },
      },
      loggerMergeWithExisting: true,
      ...(options.exportInterval === undefined
        ? {}
        : {
            loggerExportInterval: options.exportInterval,
            metricsExportInterval: options.exportInterval,
            tracerExportInterval: options.exportInterval,
          }),
    }).pipe(Layer.provide(OtlpSerialization.layerJson)),
    Layer.succeed(UrlParams.CurrentRedactedNames, SECRET_QUERY_PARAMS),
  ).pipe(
    // A trace past what the collector accepts would be dropped whole: split it before it gets there.
    (exported) => TraceBudget.layer().pipe(Layer.provideMerge(exported)),
  );
  return options.level === undefined
    ? exporter
    : LiveLevel.gateAll(options.level).pipe(Layer.provideMerge(exporter));
};
