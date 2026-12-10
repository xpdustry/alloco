import { DomainRouting } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type HttpDomain = Schemas["HttpDomain"];
type RedirectStatus = DomainRouting.RedirectStatus;

export interface RouteDraft {
  /** Stable across edits, so a removed row takes its own inputs with it. */
  readonly key: string;
  readonly path: string;
  /** `""` until a target is picked. */
  readonly portId: string;
  readonly stripPrefix: boolean;
}

export interface RoutingDraft {
  readonly mode: "proxy" | "redirect";
  readonly to: string;
  readonly status: RedirectStatus;
  readonly preservePath: boolean;
  readonly routes: ReadonlyArray<RouteDraft>;
}

export const STATUSES: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "308", label: "308 Permanent (keeps request method)" },
  { value: "301", label: "301 Permanent (classic; converts POST to GET)" },
  { value: "307", label: "307 Temporary (keeps request method)" },
  { value: "302", label: "302 Temporary (classic; converts POST to GET)" },
];

export const statusOf = (value: string): RedirectStatus =>
  DomainRouting.REDIRECT_STATUSES.find((status) => String(status) === value) ?? 308;

export const routingDraftOf = (domain: HttpDomain): RoutingDraft => ({
  mode: domain.redirect === null ? "proxy" : "redirect",
  to: domain.redirect?.to ?? "",
  status: domain.redirect?.status ?? 308,
  preservePath: domain.redirect?.preservePath ?? true,
  routes: domain.routes.map((route) => ({
    key: route.path,
    path: route.path,
    portId: route.portId,
    stripPrefix: route.stripPrefix,
  })),
});

const routesOf = (draft: RoutingDraft) =>
  draft.mode === "redirect"
    ? []
    : draft.routes.map(({ path, portId, stripPrefix }) => ({ path, portId, stripPrefix }));

const sameRoutes = (
  domain: HttpDomain,
  routes: ReadonlyArray<{ path: string; portId: string; stripPrefix: boolean }>,
) =>
  domain.routes.length === routes.length &&
  domain.routes.every((route, index) => {
    const twin = routes[index];
    return (
      twin !== undefined &&
      twin.path === route.path &&
      twin.portId === route.portId &&
      twin.stripPrefix === route.stripPrefix
    );
  });

/** Only what changed, as `domainUpdateOf` does for the rest of the domain. */
export const routingUpdateOf = (
  domain: HttpDomain,
  draft: RoutingDraft,
): Pick<Schemas["DomainUpdate"], "redirect" | "routes"> => {
  const redirect =
    draft.mode === "redirect"
      ? { to: draft.to.trim(), status: draft.status, preservePath: draft.preservePath }
      : null;
  const routes = DomainRouting.byPrecedence(routesOf(draft));
  const kept =
    redirect === null
      ? domain.redirect === null
      : domain.redirect !== null &&
        domain.redirect.to === redirect.to &&
        domain.redirect.status === redirect.status &&
        domain.redirect.preservePath === redirect.preservePath;
  return {
    ...(kept ? {} : { redirect }),
    ...(sameRoutes(domain, routes) ? {} : { routes: [...routes] }),
  };
};

/** Why the routing cannot be saved yet, by field, or `null`; `detail` is `""` when nothing needs saying. */
export const routingProblem = (
  hostname: string,
  draft: RoutingDraft,
): DomainRouting.Problem | null => {
  if (draft.mode === "redirect") {
    if (draft.to.trim() === "") {
      return { pointer: "/redirect/to", detail: "" };
    }
    return (
      DomainRouting.redirectProblem(hostname, {
        to: draft.to.trim(),
        status: draft.status,
        preservePath: draft.preservePath,
      }) ?? null
    );
  }
  const blank = draft.routes.findIndex((route) => route.path === "");
  if (blank !== -1) return { pointer: `/routes/${blank}/path`, detail: "" };
  const invalid = DomainRouting.routesProblem(draft.routes);
  if (invalid !== undefined) return invalid;
  const unpicked = draft.routes.findIndex((route) => route.portId === "");
  if (unpicked === -1) return null;
  return { pointer: `/routes/${unpicked}/portId`, detail: "Pick the port this path goes to." };
};
