import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as GatewayPorts from "./GatewayPorts.ts";

class GatewayPortClaimed extends Schema.TaggedError<GatewayPortClaimed>()("GatewayPortClaimed", {
  port: Schema.Int,
  protocol: Schema.String,
  server: Schema.String,
}) {
  override get message() {
    return `The gateway cannot use port ${this.port}/${this.protocol}. Server ${this.server} publishes it. Set ${GatewayPorts.HTTP_VARIABLE} and ${GatewayPorts.HTTPS_VARIABLE} to other ports.`;
  }
}

const ClaimRow = Schema.Struct({
  host_port: Schema.Int,
  protocol: Schema.String,
  server: Schema.String,
});

/** A published port's DNAT rule takes its traffic before a listener on the host does. */
export const claimOn = Effect.fn("GatewayClaims.claimOn")(function* (
  ports: GatewayPorts.GatewayPorts,
) {
  const sql = yield* ReadSql;
  const claims = yield* sql`
    SELECT c.host_port, c.protocol, u.name AS server
    FROM port_claim c JOIN unit_port p ON p.id = c.port_id JOIN unit u ON u.id = p.unit_id
    WHERE c.host_port IN (${ports.httpPort}, ${ports.httpsPort})
    ORDER BY c.host_port, c.protocol
  `.pipe(Rows.all(ClaimRow));
  const taken = Arr.findFirst(claims, (claim) =>
    GatewayPorts.listenersOf(ports).some(
      ({ port, protocol }) => port === claim.host_port && protocol === claim.protocol,
    ),
  );
  return Option.map(taken, ({ host_port: port, protocol, server }) =>
    GatewayPortClaimed.make({ port, protocol, server }),
  );
});
