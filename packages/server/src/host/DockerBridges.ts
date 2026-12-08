import * as NodeFS from "node:fs";

import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { type Route, ipv4Routes, ipv6Routes } from "./Proc.ts";

/**
 * Docker names its default bridge `docker0`, each user-defined bridge network `br-<id>`, and the
 * bridge Swarm's overlay containers leave the host through `docker_gwbridge`. Every interface also
 * carries link-local (`fe80::/64`) and multicast (`ff00::/8`) routes, which are no bridge's subnet.
 */
const isDockerBridge = (route: Route) =>
  (route.device === "docker0" ||
    route.device === "docker_gwbridge" ||
    route.device.startsWith("br-")) &&
  !Str.endsWith("/0")(route.destination) &&
  !/^f(?:e[89ab]|f)/u.test(route.destination);

/** The subnets the host routes to Docker bridges. */
export const bridgeNetworks = (routes: ReadonlyArray<Route>): ReadonlyArray<string> =>
  Arr.dedupe(Arr.map(Arr.filter(routes, isDockerBridge), (route) => route.destination));

/** A host booted with IPv6 off has no `/proc/net/ipv6_route`, and no IPv6 bridge either. */
const readIfThere = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";

/**
 * Reads the Docker bridges' IPv4 and IPv6 subnets from the node's network namespace (the host's,
 * as alloco runs with `--network host`) at each call, so a bridge made a moment ago is already
 * there; `undefined` when the routes cannot be read.
 */
export const reader =
  (file = "/proc/net/route", ipv6File = "/proc/net/ipv6_route") =>
  (): ReadonlyArray<string> | undefined => {
    try {
      return bridgeNetworks([
        ...ipv4Routes(NodeFS.readFileSync(file, "utf8")),
        ...ipv6Routes(readIfThere(ipv6File)),
      ]);
    } catch {
      return undefined;
    }
  };
