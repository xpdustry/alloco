import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Keeps a bridge address off reuse until Caddy is seen running a config without it. */
const fenceAddress = (port: string) =>
  `INSERT INTO gateway_fence (kind, value, revision)
     SELECT 'address', u.bridge_ip, i.gateway_revision
     FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
     WHERE p.id = ${port}
     ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;`;

const statements: ReadonlyArray<string> = [
  // An `http` claim that answers every request with a redirect instead of proxying to its port.
  `ALTER TABLE domain_claim ADD COLUMN redirect_to TEXT
   CHECK (redirect_to IS NULL OR kind = 'http')`,
  `ALTER TABLE domain_claim ADD COLUMN redirect_status INTEGER
   CHECK (redirect_status IN (301, 302, 307, 308))`,
  `ALTER TABLE domain_claim ADD COLUMN redirect_preserve_path INTEGER
   CHECK (redirect_preserve_path IN (0, 1)
     AND (redirect_to IS NULL) = (redirect_status IS NULL)
     AND (redirect_to IS NULL) = (redirect_preserve_path IS NULL))`,

  // Path prefixes of an `http` claim sent to another HTTP port of the claim's organisation. Rows
  // are replaced, never updated. Each goes before its claim or its port does (see the triggers
  // below), so the address it routed to is fenced while the port still names it.
  `CREATE TABLE domain_route (
    claim_id TEXT NOT NULL REFERENCES domain_claim (id),
    path TEXT NOT NULL COLLATE NOCASE CHECK (path GLOB '/*/[*]'),
    port_id TEXT NOT NULL REFERENCES unit_port (id),
    strip_prefix INTEGER NOT NULL CHECK (strip_prefix IN (0, 1)),
    PRIMARY KEY (claim_id, path)
  ) STRICT`,
  `CREATE INDEX domain_route_port ON domain_route (port_id)`,
  `CREATE TRIGGER domain_route_immutable BEFORE UPDATE ON domain_route
   BEGIN SELECT RAISE (ABORT, 'domain_route rows are immutable'); END`,
  `CREATE TRIGGER domain_route_insert_kind BEFORE INSERT ON domain_route
   WHEN (SELECT kind = 'http' AND redirect_to IS NULL FROM domain_claim WHERE id = NEW.claim_id)
     IS NOT 1
     OR (SELECT http = 1 AND protocol = 'tcp' FROM unit_port WHERE id = NEW.port_id) IS NOT 1
   BEGIN SELECT RAISE (ABORT, 'a path route joins a proxied http domain to an http port'); END`,
  `CREATE TRIGGER domain_claim_redirect_routes BEFORE UPDATE OF redirect_to ON domain_claim
   WHEN NEW.redirect_to IS NOT NULL AND EXISTS (SELECT 1 FROM domain_route WHERE claim_id = NEW.id)
   BEGIN SELECT RAISE (ABORT, 'a redirecting domain routes no paths'); END`,
  `CREATE TRIGGER unit_port_http_fixed_routes BEFORE UPDATE OF http ON unit_port
   WHEN OLD.http <> NEW.http AND EXISTS (SELECT 1 FROM domain_route WHERE port_id = OLD.id)
   BEGIN SELECT RAISE (ABORT, 'a port with path routes keeps its http flag'); END`,
  `CREATE TRIGGER domain_claim_routes_release BEFORE DELETE ON domain_claim
   BEGIN DELETE FROM domain_route WHERE claim_id = OLD.id; END`,
  `CREATE TRIGGER unit_port_routes_release BEFORE DELETE ON unit_port
   BEGIN DELETE FROM domain_route WHERE port_id = OLD.id; END`,

  // Bump `gateway_revision` on any route-affecting change so Caddy always reconciles.
  `CREATE TRIGGER domain_route_gateway_insert AFTER INSERT ON domain_route
   BEGIN UPDATE installation SET gateway_revision = gateway_revision + 1; END`,
  `CREATE TRIGGER domain_route_gateway_delete AFTER DELETE ON domain_route
   BEGIN
     UPDATE installation SET gateway_revision = gateway_revision + 1;
     ${fenceAddress("OLD.port_id")}
   END`,
  `CREATE TRIGGER domain_claim_gateway_redirect
   AFTER UPDATE OF redirect_to, redirect_status, redirect_preserve_path ON domain_claim
   WHEN NEW.kind = 'http'
   BEGIN
     UPDATE installation SET gateway_revision = gateway_revision + 1;
     ${fenceAddress("OLD.port_id")}
   END`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
