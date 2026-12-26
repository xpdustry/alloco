import type { HttpClientError, HttpClientRequest } from "effect/http";
import * as Predicate from "effect/Predicate";

/** The requests that can be sent again although they are not GETs. */
const REPEATABLE = /\/(?:checks|recipe-checks|preview|update\/check|pairings\/claim)$/u;

/** What a runtime reports when it could not even connect. */
const NEVER_SENT: ReadonlySet<unknown> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/** A proxy that lost the node, before or after the node took the request. */
const LOST_STATUSES: ReadonlySet<number> = new Set([502, 504]);

const isChange = ({ method, url }: HttpClientRequest.HttpClientRequest) =>
  method !== "GET" && method !== "HEAD" && !REPEATABLE.test(url.split(/[?#]/u, 1)[0] ?? "");

export const isLostStatus = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  LOST_STATUSES.has(status) && isChange(request);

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
