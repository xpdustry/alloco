/** Optional OTLP/HTTP JSON exporter for spans, metrics, and logs. Preserves existing stdout and file loggers. */
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as UrlParams from "effect/http/UrlParams";
import * as Layer from "effect/Layer";
import * as Otlp from "effect/observability/Otlp";
import type * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

export type Headers = Readonly<Record<string, string>>;

export interface Options {
  /** Collector base URL; `/v1/traces`, `/v1/metrics`, and `/v1/logs` are appended. */
  readonly baseUrl: string;
  /** Headers sent with every export (may contain credentials; never logged). */
  readonly headers?: Redacted.Redacted<Headers> | undefined;
  readonly serviceVersion: string;
  readonly exportInterval?: Duration.Input | undefined;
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

export const headersConfig = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.mapEffect((found) =>
      Option.match(found, {
        onNone: () => Effect.succeed(Option.none<Redacted.Redacted<Headers>>()),
        onSome: (text) =>
          text.pipe(
            Redacted.value,
            parseHeaders,
            Result.match({
              onFailure: (reason) =>
                Effect.fail(
                  new Config.ConfigError(
                    new ConfigProvider.SourceError({ message: `${name}: ${reason}` }),
                  ),
                ),
              onSuccess: (headers) => Effect.succeedSome(Redacted.make(headers)),
            }),
          ),
      }),
    ),
  );

/** Query parameters carrying a one-time code, a token or a signature: never exported or logged as given. */
export const SECRET_QUERY_PARAMS: ReadonlyArray<string> = [
  ...Arr.filter(UrlParams.CurrentRedactedNames.defaultValue(), Predicate.isString),
  "code",
  "token",
  "secret",
  "password",
];

export const layer = (
  options: Options,
): Layer.Layer<OtlpExporter.Flusher, never, HttpClient.HttpClient> =>
  Layer.merge(
    Otlp.layer({
      baseUrl: options.baseUrl,
      ...(options.headers === undefined ? {} : { headers: Redacted.value(options.headers) }),
      resource: { serviceName: "alloco", serviceVersion: options.serviceVersion },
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
  );
