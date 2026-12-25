/**
 * A day of web traffic in the gateway's access log, as Caddy writes it, for the showcase's domains:
 * mostly pages and assets, some redirects, crawlers finding nothing, and the odd failure.
 */
import * as GatewayConfig from "@alloco/server/domains/CaddyConfig.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

export interface Site {
  readonly unit: string;
  readonly hostnames: ReadonlyArray<string>;
}

const HOUR_MS = 60 * 60 * 1000;
const SPAN_MS = 26 * HOUR_MS;
const PER_SITE = 400;

const PATHS: ReadonlyArray<readonly [method: string, uri: string, status: number]> = [
  ["GET", "/", 200],
  ["GET", "/", 200],
  ["GET", "/assets/app.js", 200],
  ["GET", "/assets/app.css", 304],
  ["GET", "/favicon.ico", 200],
  ["GET", "/api/status", 200],
  ["GET", "/api/servers?page=2", 200],
  ["POST", "/api/login?next=/dashboard", 200],
  ["POST", "/api/session?token=fake-secret", 401],
  ["GET", "/login", 302],
  ["GET", "/wp-login.php", 404],
  ["GET", "/.env", 404],
  ["PUT", "/api/settings", 204],
  ["DELETE", "/api/sessions/42", 204],
  ["GET", "/api/report", 502],
  ["GET", "/healthz", 200],
];

const CLIENTS = ["203.0.113.9", "198.51.100.24", "192.0.2.77", "2001:db8::17"];

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** A fixed walk: the same traffic each run, no randomness to seed. */
const pick = <A>(items: ReadonlyArray<A>, n: number): A =>
  Arr.getUnsafe(items, (n * 2_654_435_761) % items.length);

interface Line {
  readonly unit: string;
  readonly host: string;
  readonly at: number;
  readonly n: number;
}

const encode = ({ unit, host, at, n }: Line) => {
  const [method, uri, status] = pick(PATHS, n);
  return encodeLine({
    level: "info",
    ts: at / 1000,
    logger: "http.log.access.alloco",
    msg: "handled request",
    request: {
      remote_ip: "172.18.0.1",
      client_ip: pick(CLIENTS, n + 3),
      proto: "HTTP/2.0",
      method,
      host,
      uri,
    },
    duration: status >= 500 ? 2.4 + (n % 7) / 10 : ((n * 37) % 180) / 1000,
    size: status === 204 || status === 304 ? 0 : 512 + ((n * 7919) % 48_000),
    status,
    [GatewayConfig.UNIT_FIELD]: unit,
  });
};

/** Writes the log, oldest line first, its newest a minute old. */
export const write = Effect.fn("FakeAccessLog.write")(function* (
  path: string,
  sites: ReadonlyArray<Site>,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const lines = sites.flatMap((site, s) =>
    Arr.makeBy(PER_SITE, (i): Line => {
      const n = s * PER_SITE + i;
      const at = now - 60_000 - Math.floor((SPAN_MS * i) / PER_SITE) - s * 911;
      return { unit: site.unit, host: pick(site.hostnames, n), at, n };
    }),
  );
  const ordered = Arr.sort(
    lines,
    Order.mapInput(Order.Number, (line: Line) => line.at),
  );
  const text = yield* Effect.forEach(ordered, encode, { concurrency: 1 }).pipe(Effect.orDie);
  yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  yield* fs.writeFileString(path, text.map((line) => `${line}\n`).join(""));
});
