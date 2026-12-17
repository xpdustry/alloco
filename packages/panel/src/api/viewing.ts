/**
 * Whether this tab shows the node as someone else sees it. The server refuses every change while
 * the session does, but the session is shared by all its tabs: one left open past the view's end
 * still shows their screen. So a tab that shows a view sends no change of its own accord.
 */
import type { components } from "./schema.d.ts";

type Me = components["schemas"]["Me"];

export const READ_ONLY = "Viewing is read-only. Exit the view to make changes.";

let viewing = false;

/** Follows what the tab shows: called with each `Me` as it lands. */
export const showAs = (me: Me | null) => {
  viewing = (me?.viewing ?? null) !== null;
};

export const isViewing = () => viewing;

/** Requests that change nothing though they are not GETs, and the ways out of a view. */
const ALLOWED: ReadonlySet<string> = new Set([
  "/v1/me/view",
  "/v1/auth/logout",
  "/v1/checks",
  "/v1/recipe-checks",
  "/v1/me/pairings/preview",
  "/v1/system/update/check",
]);

/** The server's own refusal, as it answers a change sent while viewing. */
export const REFUSAL = {
  type: "https://alloco.dev/problems/forbidden",
  status: 403,
  title: "Permission denied",
  detail: READ_ONLY,
  missing: [],
} as const;

/** The answer to a change this tab must not send, or `null` to send it. */
export const heldBack = (request: Pick<Request, "method" | "url">): Response | null => {
  if (!viewing || request.method === "GET" || request.method === "HEAD") return null;
  const path = new URL(request.url).pathname;
  if (ALLOWED.has(path)) return null;
  if (request.method === "POST" && /^\/v1\/units\/[^/]+\/managed-files\/preview$/u.test(path))
    return null;
  return Response.json(REFUSAL, {
    status: REFUSAL.status,
    headers: { "content-type": "application/problem+json" },
  });
};
