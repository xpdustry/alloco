import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import type { NodeProbe as HostProbe } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { OVERLAY_FILE } from "#domains/CaddyConfig.ts";
import * as Identity from "#domains/DomainIdentity.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import { type OverlayStatus, NOT_OURS } from "#domains/GatewayStatus.ts";

import type { Check } from "./HostChecks.ts";

export interface ForeignGateway {
  readonly seen: string;
  readonly unknown?: boolean;
  /** Its ID. */
  readonly container: string | null;
}

export const gatewayPorts = (
  probe: Pick<HostProbe, "portsFree">,
  { httpPort, httpsPort }: GatewayPorts.GatewayPorts,
  serving: boolean,
  foreign: ReadonlyArray<ForeignGateway> | null = [],
): Check => {
  const both = `${httpPort} and ${httpsPort}`;
  const title = `Ports ${both}`;
  const free = probe.portsFree.http && probe.portsFree.https;
  const taken = Arr.join(
    [
      ...(probe.portsFree.http ? [] : [String(httpPort)]),
      ...(probe.portsFree.https ? [] : [String(httpsPort)]),
    ],
    " and ",
  );
  if (foreign === null) {
    return {
      id: "gateway-ports",
      status: "report",
      title,
      found: "Other gateways could not be checked.",
      effect: "Another gateway may be serving these ports.",
      fix: [
        { text: "Check that containerd can read the containers on this host, then try again." },
      ],
    };
  }
  const [first] = foreign;
  if (first !== undefined) {
    const named = Arr.dedupe(
      Arr.getSomes(Arr.map(foreign, (gateway) => Option.fromNullishOr(gateway.container))),
    );
    return {
      id: "gateway-ports",
      status: "degraded",
      title:
        first.unknown === true
          ? "Another gateway may be running on this host"
          : "Another gateway runs on this host",
      found: `${free ? `${both} are free, but` : `${taken} in use, and`} ${first.seen}`,
      effect: `Another gateway may be serving ports ${both}. Alloco cannot configure or remove it.`,
      fix:
        named.length > 0
          ? [
              {
                text: `It belongs to another installation. If nobody needs it, stop it with that installation's own command, or remove container ${Arr.join(named, ", ")} from containerd.`,
              },
            ]
          : [{ text: "Stop the other gateway before starting this node's gateway." }],
    };
  }
  if (free || serving) {
    return {
      id: "gateway-ports",
      status: "pass",
      title,
      found: free ? `${both} are free` : `${taken} bound by Alloco's gateway`,
      effect: "The gateway can serve domains.",
      fix: null,
    };
  }
  return {
    id: "gateway-ports",
    status: "degraded",
    title: "Another program uses the gateway's ports",
    found: `${taken} in use, and Alloco's gateway is not serving`,
    effect: "No domain can be reached.",
    fix: [
      { text: "Stop the program that uses the port, then sync the gateway. Find it on the host:" },
      { command: "ss -ltnp" },
    ],
  };
};

export const gatewayOverlay = (overlay: OverlayStatus): Check => {
  const base = { id: "gateway-overlay", title: "Gateway overlay" };
  switch (overlay.state) {
    case "refused":
      return {
        ...base,
        status: "degraded",
        title: "Gateway overlay is not applied",
        found: `${OVERLAY_FILE} is not applied: ${overlay.detail ?? "no reason given"}`,
        effect: "Custom overlay handlers are not running on any domain.",
        fix: [
          {
            text: `Fix or remove ${OVERLAY_FILE} in Alloco's data directory (/srv/alloco/data by default). Then sync the gateway to apply it at once.`,
          },
        ],
      };
    case "applied":
      return {
        ...base,
        status: "pass",
        found: `${OVERLAY_FILE} is applied: ${overlay.detail ?? ""}`,
        effect: "Overlay handlers run on all unit domains and never on the panel.",
        fix: null,
      };
    case "pending":
      return {
        ...base,
        status: "pass",
        found: `${OVERLAY_FILE} is waiting for the gateway to accept a config`,
        effect: "See the gateway check for why configuration is not yet applied.",
        fix: null,
      };
    case "none":
      return {
        ...base,
        status: "pass",
        found: `No ${OVERLAY_FILE}`,
        effect: "The gateway is serving Alloco's default configuration.",
        fix: null,
      };
  }
};

export const makeGatewayChecks = Effect.gen(function* () {
  const engine = yield* Engine;

  const findForeignGateways = Effect.fn("NodeProbe.findForeignGateways")(function* (
    ports: GatewayPorts.GatewayPorts,
    lastError: { readonly tag: string; readonly detail: string } | null,
  ) {
    const live = yield* engine.listLiveMounters.pipe(
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        () => Effect.succeed(null),
      ),
    );
    if (live === null)
      return lastError?.tag === NOT_OURS ? [{ seen: lastError.detail, container: null }] : null;
    const containers = Arr.filterMap(live, (found): Result.Result<ForeignGateway, void> => {
      if (found.labels[Label.kind] !== "gateway") return Result.failVoid;
      const owner = Identity.whose(engine.installation, { labels: found.labels });
      return owner.kind === "foreign" && GatewayPorts.mayShare(ports, found.labels)
        ? Result.succeed({
            unknown: found.state === "unknown",
            seen:
              found.state === "unknown"
                ? `cannot read the state of ${Identity.describe(owner)} gateway ${found.name}`
                : `${Identity.describe(owner)} gateway runs here as ${found.name}`,
            container: found.id,
          })
        : Result.failVoid;
    });
    const answering: ReadonlyArray<ForeignGateway> =
      lastError?.tag === NOT_OURS ? [{ seen: lastError.detail, container: null }] : [];
    return [...containers, ...answering];
  });

  return { findForeignGateways };
});
