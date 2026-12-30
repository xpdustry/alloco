/**
 * Resolves raw request paths to contract route templates (e.g. `/api/units/:unitId`) for
 * bounded-cardinality request metrics, including requests rejected before routing.
 */
import { Api } from "@alloco/contract";
import { FindMyWay } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as Str from "effect/String";

export const EVENTS_PATH = "/api/events";
export const CONSOLE_PATH = "/api/units/:unitId/console";
/** Effect's MCP endpoint (`McpHttp.ts`): bearer tokens only, errors in JSON-RPC as Effect wrote them. */
export const MCP_PATH = "/api/mcp";

/** Fallback metric label for unmatched `/api` paths so scans stay bounded to one series. */
export const UNMATCHED = "unmatched";
export const PANEL = "panel";

const routes = FindMyWay.make<string>(FindMyWay.strictConfig);
routes.on("GET", EVENTS_PATH, EVENTS_PATH);
routes.on("GET", CONSOLE_PATH, CONSOLE_PATH);
routes.on(["POST", "DELETE"], MCP_PATH, MCP_PATH);
HttpApi.reflect(Api, {
  onGroup: () => undefined,
  onEndpoint: ({ endpoint: { method, path } }) => routes.on(method, `/${Str.slice(1)(path)}`, path),
});

export const routeOf = (method: string, path: string): string =>
  path === "/api" || Str.startsWith("/api/")(path)
    ? (routes.find(method === "HEAD" ? "GET" : method, path)?.handler ?? UNMATCHED)
    : PANEL;
