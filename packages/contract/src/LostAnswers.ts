import * as Effect from "effect/Effect";
import { HttpClientError, type HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Predicate from "effect/Predicate";

/** The requests that change nothing although they are not GETs. */
const READS = /\/(?:checks|recipe-checks|preview|update\/check|reveal|master-key\/export)$/u;

/** What a runtime reports when it could not even connect, `EPROTO` for a failed TLS handshake. */
const NEVER_SENT: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPROTO",
]);

/** A proxy that lost the node, before or after the node took the request. */
const LOST_STATUSES: ReadonlySet<number> = new Set([502, 504]);

const isChange = ({ method, url }: HttpClientRequest.HttpClientRequest) =>
  method !== "GET" && method !== "HEAD" && !READS.test(url.split(/[?#]/u, 1)[0] ?? "");

export const isLostStatus = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  LOST_STATUSES.has(status) && isChange(request);

/** Fails as lost when the answer to a change is cut off or empty, or is a page of something in between. */
export const whole = (response: HttpClientResponse.HttpClientResponse) =>
  response.status < 300 &&
  response.status !== 204 &&
  isChange(response.request) &&
  /^(?:application\/json\b|text\/html\b|$)/u.test(response.headers["content-type"] ?? "")
    ? response.json.pipe(
        Effect.andThen(response.text),
        Effect.filterOrFail(
          (text) => text !== "",
          () =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.EmptyBodyError({ request: response.request, response }),
            }),
        ),
        Effect.as(response),
      )
    : Effect.succeed(response);

/** Whether a failed request is a change that the node may have made: its answer never arrived whole. */
export const isLost = ({ reason, response }: HttpClientError.HttpClientError) => {
  if (!isChange(reason.request)) return false;
  if (response !== undefined)
    return response.status < 300
      ? reason._tag !== "StatusCodeError"
      : isLostStatus(reason.request, response.status);
  if (reason._tag !== "TransportError") return false;
  const { cause } = reason;
  return !(Predicate.hasProperty(cause, "code") && NEVER_SENT.has(cause.code));
};
