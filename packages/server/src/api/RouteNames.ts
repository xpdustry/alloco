/**
 * Resolves raw request paths to contract route templates (e.g. `/v1/units/:unitId`) for
 * bounded-cardinality request metrics, including requests rejected before routing.
 */
import { Api } from "@alloco/contract";
import * as Arr from "effect/Array";
import { HttpApi } from "effect/http-api";
import * as Str from "effect/String";

export const EVENTS_PATH = "/v1/events";
export const CONSOLE_PATH = "/v1/units/:unitId/console";
export const FORWARD_PATH = "/v1/units/:unitId/ports/:containerPort/forward";
/** Effect's MCP endpoint (`McpHttp.ts`): bearer tokens only, errors in JSON-RPC as Effect wrote them. */
export const MCP_PATH = "/v1/mcp";

/** Fallback metric label for unmatched `/v1` paths so scans stay bounded to one series. */
export const UNMATCHED = "unmatched";
export const PANEL = "panel";

interface Template {
  readonly method: string;
  readonly path: string;
  readonly segments: ReadonlyArray<string>;
  /** Tie-breaker preferring literal segments over parameters, leftmost first. */
  readonly rank: string;
}

const segmentsOf = (path: string) => Arr.filter(Str.split(path, "/"), Str.isNonEmpty);

const isParam = (segment: string) => Str.startsWith(":")(segment);

const templateOf = (method: string, path: string): Template => {
  const segments = segmentsOf(path);
  return {
    method,
    path,
    segments,
    rank: Arr.map(segments, (segment) => (isParam(segment) ? "0" : "1")).join(""),
  };
};

const reflected = (): ReadonlyArray<Template> => {
  const found: Array<Template> = [
    templateOf("GET", EVENTS_PATH),
    templateOf("GET", CONSOLE_PATH),
    templateOf("GET", FORWARD_PATH),
    templateOf("POST", MCP_PATH),
    templateOf("DELETE", MCP_PATH),
  ];
  HttpApi.reflect(Api, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint }) => {
      found.push(templateOf(endpoint.method, endpoint.path));
    },
  });
  return found;
};

const TEMPLATES = reflected();

const fits = (template: Template, segments: ReadonlyArray<string>) =>
  template.segments.length === segments.length &&
  Arr.every(template.segments, (segment, index) => isParam(segment) || segment === segments[index]);

export const routeOf = (method: string, path: string): string => {
  if (path !== "/v1" && !Str.startsWith("/v1/")(path)) return PANEL;
  const segments = segmentsOf(path);
  // HEAD requests resolve to their GET route.
  const asked = method === "HEAD" ? "GET" : method;
  let best: Template | undefined;
  for (const template of TEMPLATES) {
    if (template.method !== asked || !fits(template, segments)) continue;
    if (best === undefined || template.rank > best.rank) best = template;
  }
  return best?.path ?? UNMATCHED;
};
