import * as NodeHttp from "node:http";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as UrlParams from "effect/http/UrlParams";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Metric from "effect/Metric";
import { OtlpExporter } from "effect/observability";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as Metrics from "./Metrics.ts";
import * as Telemetry from "./Telemetry.ts";
import * as TraceBudget from "./TraceBudget.ts";

const SECRET = "s3cr3t-collector-token";

interface Export {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/** An OTLP/HTTP collector on 127.0.0.1 that keeps every export it is sent. */
const collector = Effect.acquireRelease(
  Effect.callback<{
    readonly server: NodeHttp.Server;
    readonly url: string;
    readonly got: Array<Export>;
  }>((resume) => {
    const got: Array<Export> = [];
    const server = NodeHttp.createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        got.push({
          path: request.url ?? "",
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resume(Effect.succeed({ server, url: `http://127.0.0.1:${port}`, got }));
    });
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
);

describe("Telemetry", () => {
  it("reads Key=Value pairs, values keeping their own `=`", () => {
    assert.deepStrictEqual(
      Telemetry.parseHeaders(" Authorization=Bearer abc== , x-scope-orgid = 42 ,"),
      Result.succeed({ Authorization: "Bearer abc==", "x-scope-orgid": "42" }),
    );
    assert.deepStrictEqual(Telemetry.parseHeaders(""), Result.succeed({}));
    assert.deepStrictEqual(
      Telemetry.parseHeaders("a=1,=2"),
      Result.fail("pair 2 is not Key=Value"),
    );
  });

  it("refuses malformed headers and endpoints without echoing them", () => {
    const failed = Telemetry.parseHeadersStrictly(`token=fine,${SECRET}`);
    assert.deepStrictEqual(failed, Result.fail("pair 2 is not Key=Value"));
    for (const [text, reason] of [
      [`Authorization=${SECRET}\r\nX-Injected: 1`, "pair 1 holds a control character"],
      [`bad name=${SECRET}`, "pair 1 has no valid header name"],
      [" , ", "no Key=Value pair"],
    ] as const) {
      assert.deepStrictEqual(Telemetry.parseHeadersStrictly(text), Result.fail(reason));
    }
    assert.deepStrictEqual(
      Telemetry.parseHeadersStrictly("Authorization=Bearer a b,X-Scope=1"),
      Result.succeed({ Authorization: "Bearer a b", "X-Scope": "1" }),
    );
    assert.strictEqual(
      Telemetry.endpointProblem(`https://user:${SECRET}@otel.example`),
      "must not hold credentials: send them as OTLP headers",
    );
    assert.strictEqual(Telemetry.endpointProblem(SECRET), "is not a URL");
    assert.strictEqual(
      Telemetry.endpointProblem("ftp://otel.example"),
      "must be http:// or https://",
    );
    for (const text of [
      `https://otel.example/?token=${SECRET}`,
      `https://otel.example/#${SECRET}`,
      "https://otel.example/?",
    ]) {
      assert.strictEqual(
        Telemetry.endpointProblem(text),
        "must not hold a query or fragment: send credentials as OTLP headers",
      );
    }
    assert.strictEqual(Telemetry.endpointProblem("http://127.0.0.1:4318"), undefined);
    assert.strictEqual(Telemetry.endpointProblem("https://otel.example/otlp/"), undefined);
  });

  // A real collector on loopback: the exporter's own HTTP client sends to it.
  it.live(
    "flushes spans and the node's metrics to the collector with its headers, logging none",
    () =>
      Effect.gen(function* () {
        const { url, got } = yield* collector;
        const logged: Array<string> = [];
        const capture = EffectLogger.layer([
          EffectLogger.make((options) => {
            logged.push(EffectLogger.formatJson.log(options));
          }),
        ]);
        const exporter = Telemetry.layer({
          baseUrl: url,
          headers: Redacted.make({ "x-collector-token": SECRET }),
          serviceVersion: "9.9.9",
          instanceId: "ins_probe",
          nodeName: "node-probe",
        }).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
        yield* Effect.gen(function* () {
          yield* Effect.logInfo("telemetry.test", { headers: "none here" });
          yield* Metrics.httpRequest({
            method: "GET",
            route: "/v1/units/:unitId",
            status: 404,
            durationMs: 12,
          });
          yield* Effect.void.pipe(Effect.withSpan("Telemetry.probe"));
          // One past the budget: the exported tracer splits it rather than send a trace too big.
          yield* Effect.forEach(
            Arr.range(1, TraceBudget.MAX_SPANS),
            () => Effect.void.pipe(Effect.withSpan("Telemetry.tick")),
            { concurrency: 1, discard: true },
          ).pipe(Effect.withSpan("Telemetry.loop"));
          const redactedNames = yield* UrlParams.CurrentRedactedNames;
          assert.notInclude(
            UrlParams.redactUrl(
              "https://alloco.example/invites?code=live-invite-secret&tab=1",
              redactedNames,
            ),
            "live-invite-secret",
          );
          yield* (yield* OtlpExporter.Flusher).flush;
        }).pipe(Effect.provide(exporter.pipe(Layer.provide(capture))));

        const traces = got.filter((sent) => sent.path === "/v1/traces");
        const metrics = got.filter((sent) => sent.path === "/v1/metrics");
        assert.isTrue(traces.some((sent) => sent.body.includes('"Telemetry.probe"')));
        assert.isTrue(traces.some((sent) => sent.body.includes(`"${TraceBudget.SPLIT_LINK}"`)));
        // Every signal names its node, or two nodes would write the same series.
        for (const path of ["/v1/traces", "/v1/metrics", "/v1/logs"]) {
          const sent = got.filter((each) => each.path === path);
          assert.isNotEmpty(sent, path);
          for (const { body } of sent) {
            assert.include(
              body,
              '{"key":"service.instance.id","value":{"stringValue":"ins_probe"}}',
            );
            assert.include(body, '{"key":"host.name","value":{"stringValue":"node-probe"}}');
          }
        }
        const metricBody = metrics.map((sent) => sent.body).join("\n");
        assert.include(metricBody, '"alloco_http_requests_total"');
        assert.include(metricBody, '"alloco_http_request_duration_ms"');
        assert.include(metricBody, '"/v1/units/:unitId"');
        assert.include(metricBody, '"4xx"');
        assert.include(traces[0]?.body ?? "", '"9.9.9"');
        for (const sent of [...traces, ...metrics]) {
          assert.strictEqual(sent.headers["x-collector-token"], SECRET);
          assert.notInclude(sent.body, SECRET);
        }
        assert.isTrue(logged.some((line) => line.includes("telemetry.test")));
        for (const line of logged) assert.notInclude(line, SECRET);
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );
});
