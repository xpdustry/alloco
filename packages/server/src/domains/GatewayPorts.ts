import { Label, type Labels } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

const DEFAULT_HTTP = 80;
const DEFAULT_HTTPS = 443;

export const DEFAULT_PANEL = 4180;

interface Uses {
  readonly panelPort?: number | undefined;
  readonly httpPort?: number | undefined;
  readonly httpsPort?: number | undefined;
}

export const clashOf = ({ panelPort, httpPort, httpsPort }: Uses): string | undefined => {
  if (httpPort !== undefined && httpPort === httpsPort) {
    return `Port ${httpPort} cannot serve both HTTP and HTTPS.`;
  }
  if (panelPort !== undefined && (panelPort === httpPort || panelPort === httpsPort)) {
    return `Port ${panelPort} cannot serve both the panel and the gateway.`;
  }
  return undefined;
};

const isPort = Schema.isBetween({ minimum: 1, maximum: 65_535 });

export const GatewayPorts = Schema.Struct({
  httpPort: Schema.Int.check(isPort),
  httpsPort: Schema.Int.check(isPort),
})
  .check(Schema.makeFilter((ports) => clashOf(ports)))
  .pipe(Schema.brand("GatewayPorts"));
export type GatewayPorts = typeof GatewayPorts.Type;

export const DEFAULT = GatewayPorts.make({ httpPort: DEFAULT_HTTP, httpsPort: DEFAULT_HTTPS });

const decode = Schema.decodeResult(GatewayPorts);

export const parse = ({
  panelPort,
  ...ports
}: typeof GatewayPorts.Encoded & { readonly panelPort: number }): Result.Result<
  GatewayPorts,
  string
> => {
  const clash = clashOf({ panelPort, ...ports });
  return clash === undefined
    ? Result.mapError(decode(ports), ({ message }) => message)
    : Result.fail(clash);
};

export const PANEL_VARIABLE = "ALLOCO_PORT";
export const HTTP_VARIABLE = "ALLOCO_HTTP_PORT";
export const HTTPS_VARIABLE = "ALLOCO_HTTPS_PORT";

export const panelPort = Config.Port(PANEL_VARIABLE).pipe(Config.withDefault(DEFAULT_PANEL));

export const config = Config.all({
  panelPort,
  httpPort: Config.Int(HTTP_VARIABLE).pipe(Config.withDefault(DEFAULT_HTTP)),
  httpsPort: Config.Int(HTTPS_VARIABLE).pipe(Config.withDefault(DEFAULT_HTTPS)),
}).pipe(
  Config.mapEffect((ports) =>
    Result.match(parse(ports), {
      onFailure: (reason) =>
        Effect.fail(
          new Config.ConfigError(
            new ConfigProvider.SourceError({
              message: `${PANEL_VARIABLE}, ${HTTP_VARIABLE} and ${HTTPS_VARIABLE}: ${reason}`,
            }),
          ),
        ),
      onSuccess: Effect.succeed,
    }),
  ),
);

export const listOf = ({ httpPort, httpsPort }: GatewayPorts): ReadonlyArray<number> => [
  httpPort,
  httpsPort,
];

/** HTTP/3 uses the HTTPS port over UDP. */
export const listenersOf = ({ httpPort, httpsPort }: GatewayPorts) =>
  [
    { protocol: "tcp", port: httpPort },
    { protocol: "tcp", port: httpsPort },
    { protocol: "udp", port: httpsPort },
  ] as const;

export const labelsOf = (ports: GatewayPorts): Labels | undefined =>
  ports.httpPort === DEFAULT.httpPort && ports.httpsPort === DEFAULT.httpsPort
    ? undefined
    : { [Label.gatewayPorts]: `${ports.httpPort}/${ports.httpsPort}` };

class GatewayPortClaimed extends Schema.TaggedError<GatewayPortClaimed>()("GatewayPortClaimed", {
  port: Schema.Int,
  protocol: Schema.String,
  server: Schema.String,
}) {
  override get message() {
    return `The gateway cannot use port ${this.port}/${this.protocol}. Server ${this.server} publishes it. Set ${HTTP_VARIABLE} and ${HTTPS_VARIABLE} to other ports.`;
  }
}

const ClaimRow = Schema.Struct({
  host_port: Schema.Int,
  protocol: Schema.String,
  server: Schema.String,
});

/** A published port's DNAT rule takes its traffic before a listener on the host does. */
export const claimOn = Effect.fn("GatewayPorts.claimOn")(function* (ports: GatewayPorts) {
  const sql = yield* ReadSql;
  const claims = yield* sql`
    SELECT c.host_port, c.protocol, u.name AS server
    FROM port_claim c JOIN unit_port p ON p.id = c.port_id JOIN unit u ON u.id = p.unit_id
    WHERE c.host_port IN (${ports.httpPort}, ${ports.httpsPort})
    ORDER BY c.host_port, c.protocol
  `.pipe(Rows.all(ClaimRow));
  const taken = Arr.findFirst(claims, (claim) =>
    listenersOf(ports).some(
      ({ port, protocol }) => port === claim.host_port && protocol === claim.protocol,
    ),
  );
  return Option.map(taken, ({ host_port: port, protocol, server }) =>
    GatewayPortClaimed.make({ port, protocol, server }),
  );
});
