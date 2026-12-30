/** The endpoints of `/api` by name, for clients that build their commands or tools from them. */
import { HttpApi, type HttpApiClient, type HttpApiEndpoint } from "effect/http-api";

import { Api } from "../Api.ts";

export type Client = HttpApiClient.ForApi<typeof Api>;

/** An endpoint as `group.endpoint`, such as `catalog.getUnit`. */
export type Route = {
  readonly [G in keyof Client]: `${G}.${Extract<keyof Client[G], string>}`;
}[keyof Client];

const endpoints = new Map<string, HttpApiEndpoint.Top>();

/** Reads the API on first use: the panel bundles this module and never asks. */
export const all = (): ReadonlyMap<string, HttpApiEndpoint.Top> => {
  if (endpoints.size === 0) {
    HttpApi.reflect(Api, {
      onGroup: () => undefined,
      onEndpoint: ({ group, endpoint }) => {
        endpoints.set(`${group.identifier}.${endpoint.identifier}`, endpoint);
      },
    });
  }
  return endpoints;
};

export const endpointOf = (route: Route): HttpApiEndpoint.Top => {
  const endpoint = all().get(route);
  if (endpoint === undefined) throw new Error(`The API has no endpoint ${route}.`);
  return endpoint;
};

/** The path of `endpoint` with its parameters filled from `values`. */
export const pathOf = (
  { path }: HttpApiEndpoint.Top,
  values: Readonly<Record<string, unknown>>,
): string =>
  path.replaceAll(/:(\w+)/gu, (_, name: string) => encodeURIComponent(String(values[name])));
