import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, type HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/** The cache stores an answer a few turns after it came in. */
const STORED = "20 millis";

const isRead = ({ method, url }: HttpClientRequest.HttpClientRequest) =>
  url.endsWith("/v1/checks") || (method === "GET" && !url.endsWith("/v1/events"));

/** A search through a large file is slow, and no event concerns it. */
const isCounted = (request: HttpClientRequest.HttpClientRequest) =>
  isRead(request) && !request.url.includes("/files/");

/** While the node starts, its 503 is the answer: which release is up. */
const isRetried = (request: HttpClientRequest.HttpClientRequest) =>
  isRead(request) && !request.url.endsWith("/v1/ready");

const RETRIES = {
  times: 3,
  schedule: Schedule.exponential("200 millis").pipe(
    Schedule.jittered,
    Schedule.while(HttpClient.retryAfterAtMost("5 seconds")),
  ),
};

/** An answer counts once its body is in too. The response keeps the text for whoever decodes it. */
const whole = (response: HttpClientResponse.HttpClientResponse) =>
  (response.headers["content-type"] ?? "").includes("json")
    ? Effect.ignore(response.text)
    : Effect.void;

/** effect/ui restarts a read that is invalidated in flight, so events on a slow line could cut every read. */
export class ReadsInFlight extends Context.Service<
  ReadsInFlight,
  { readonly landed: Effect.Effect<void> }
>()("panel/ReadsInFlight") {
  static readonly layer = Layer.effectContext(
    Effect.gen(function* () {
      const once = yield* HttpClient.HttpClient;
      const scope = yield* Effect.scope;
      const reads = yield* SubscriptionRef.make(0);
      const add = (count: number) => SubscriptionRef.update(reads, (before) => before + count);
      const counted = HttpClient.transform(once, (response, request) =>
        isCounted(request)
          ? Effect.acquireUseRelease(
              add(1),
              () => Effect.tap(response, whole),
              () => Effect.sleep(STORED).pipe(Effect.andThen(add(-1)), Effect.forkIn(scope)),
            )
          : response,
      );
      const again = HttpClient.retryTransient(counted, RETRIES);
      // The node may have made a change whose answer was lost, so only a read is sent again.
      const http = HttpClient.transform(counted, (response, request) =>
        isRetried(request) ? again.postprocess(Effect.succeed(request)) : response,
      );
      return Context.make(HttpClient.HttpClient, http).pipe(
        Context.add(ReadsInFlight, {
          landed: SubscriptionRef.changes(reads).pipe(
            Stream.filter((count) => count === 0),
            Stream.take(1),
            Stream.runDrain,
          ),
        }),
      );
    }),
  );
}
