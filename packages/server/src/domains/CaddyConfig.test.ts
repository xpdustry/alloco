import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as GatewayConfig from "./CaddyConfig.ts";
import * as CloudflareIps from "./CloudflareIps.ts";
import * as GatewayPorts from "./GatewayPorts.ts";
import * as TestCloudflare from "./TestCloudflare.ts";

const ADMIN_SOCKET = "/run/alloco/gateway/admin.sock";
const PANEL_PORT = 4100;
const TOKEN = "cf-token-0123456789abcdef";
const FORGEABLE = [
  "X-Real-IP",
  "Forwarded",
  GatewayConfig.PROXY_TOKEN_HEADER,
  GatewayConfig.CLIENT_IP_HEADER,
];

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The value at `path` inside parsed JSON; array items by index. */
const at = (value: unknown, ...path: ReadonlyArray<string | number>): unknown =>
  Arr.reduce(path, value, (current, key) => {
    if (typeof key === "number") return Arr.isArray(current) ? current[key] : undefined;
    return Predicate.isReadonlyObject(current) && !Arr.isArray(current)
      ? Object.entries(current).find(([name]) => name === key)?.[1]
      : undefined;
  });

const routesOf = (config: unknown): ReadonlyArray<unknown> => {
  const routes = at(config, "apps", "http", "servers", "alloco", "routes");
  return Arr.isArray(routes) ? routes : [];
};

const hostsOf = (route: unknown) => at(route, "match", 0, "host");

const parse = (rendered: GatewayConfig.Rendered) => rendered.json.pipe(Redacted.value, decodeJson);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isReadonlyObject(value) && !Arr.isArray(value);
const listOf = (value: unknown): ReadonlyArray<unknown> => (Arr.isArray(value) ? value : []);
const stringsOf = (value: unknown): ReadonlyArray<string> =>
  Arr.filter(listOf(value), Predicate.isString);

/** One matcher set as Caddy evaluates it: every matcher in it holds (`host`, `remote_ip`, `not`). */
const matchesSet = (set: unknown, host: string, peer: string): boolean =>
  isRecord(set) &&
  Object.entries(set).every(([matcher, value]) => {
    if (matcher === "host") return stringsOf(value).includes(host);
    if (matcher === "remote_ip")
      return CloudflareIps.contains(stringsOf(at(value, "ranges")), peer);
    if (matcher === "not") return !listOf(value).some((inner) => matchesSet(inner, host, peer));
    throw new Error(`no evaluator for the ${matcher} matcher`);
  });

/**
 * The handler a request for `host` from `peer` ends at: Caddy runs routes in order, a route
 * with no `match` or one matching set applies, and a terminal one stops it.
 */
const handlerFor = (config: unknown, host: string, peer: string): unknown => {
  let last: unknown;
  for (const route of routesOf(config)) {
    const sets = listOf(at(route, "match"));
    if (sets.length > 0 && !sets.some((set) => matchesSet(set, host, peer))) continue;
    last = listOf(at(route, "handle")).at(-1);
    if (at(route, "terminal") === true) return last;
  }
  return last;
};

const domain = (
  hostname: string,
  overrides: Partial<GatewayConfig.DomainRoute> = {},
): GatewayConfig.DomainRoute => ({
  hostname,
  upstream: { ip: "10.42.1.2", port: 8080 },
  acmeState: "active",
  dnsToken: null,
  originLock: false,
  ...overrides,
});

const desired = (overrides: Partial<GatewayConfig.Desired> = {}): GatewayConfig.Desired => ({
  installation: "ins_test",
  adminSocket: ADMIN_SOCKET,
  panel: { hostname: "panel.example.com", port: PANEL_PORT },
  cloudflare: [...TestCloudflare.V4, ...TestCloudflare.V6],
  domains: [domain("play.example.com")],
  accessLog: GatewayConfig.ACCESS_LOG,
  tlsLog: GatewayConfig.TLS_LOG,
  ...overrides,
});

describe("domains/CaddyConfig", () => {
  it.effect("names the gateway's ports to Caddy only when they are not its defaults", () =>
    Effect.gen(function* () {
      const httpOf = (gatewayPorts?: GatewayPorts.GatewayPorts) =>
        Effect.map(parse(GatewayConfig.render(desired({ gatewayPorts }))), (config) => ({
          http: at(config, "apps", "http", "http_port"),
          https: at(config, "apps", "http", "https_port"),
          listen: at(config, "apps", "http", "servers", "alloco", "listen"),
        }));
      const standard = { http: undefined, https: undefined, listen: [":443"] };
      const unset = yield* httpOf();
      assert.deepStrictEqual(unset, standard);
      const defaults = yield* httpOf(GatewayPorts.DEFAULT);
      assert.deepStrictEqual(defaults, standard);
      const moved = yield* httpOf(
        GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 8443 }),
      );
      assert.deepStrictEqual(moved, { http: 8080, https: 8443, listen: [":8443"] });
    }),
  );

  it.effect("redirects HTTP to an HTTPS port other than 443 with that port in the address", () =>
    Effect.gen(function* () {
      const serversOf = (overrides: Partial<GatewayConfig.Desired>) =>
        Effect.map(parse(GatewayConfig.render(desired(overrides))), (config) => ({
          automatic: at(config, "apps", "http", "servers", "alloco", "automatic_https"),
          redirect: at(config, "apps", "http", "servers", "alloco-redirect"),
        }));
      const caddys = { automatic: undefined, redirect: undefined };
      const standard = yield* serversOf({});
      assert.deepStrictEqual(standard, caddys);
      const onlyHttp = yield* serversOf({
        gatewayPorts: GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 443 }),
      });
      assert.deepStrictEqual(onlyHttp, caddys);

      const gatewayPorts = GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 8443 });
      const nothing = yield* serversOf({
        gatewayPorts,
        panel: { hostname: null, port: PANEL_PORT },
        domains: [],
      });
      assert.deepStrictEqual(nothing, caddys);
      const moved = yield* serversOf({
        gatewayPorts,
        domains: [domain("play.example.com"), domain("*.example.com")],
      });
      assert.deepStrictEqual(moved, {
        automatic: { disable_redirects: true },
        redirect: {
          listen: [":8080"],
          routes: [
            {
              match: [{ host: ["panel.example.com", "play.example.com", "*.example.com"] }],
              handle: [
                {
                  handler: "static_response",
                  status_code: 308,
                  headers: {
                    Location: ["https://{http.request.host}:8443{http.request.uri}"],
                  },
                  close: true,
                },
              ],
              terminal: true,
            },
          ],
        },
      });
    }),
  );

  it.effect("reads the gateway's ports, and refuses one out of range or used twice", () =>
    Effect.gen(function* () {
      const read = (env: Readonly<Record<string, string>>) =>
        Effect.provide(
          Effect.exit(GatewayPorts.config),
          ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
        );
      const unset = yield* read({});
      assert.deepStrictEqual(unset, Exit.succeed(GatewayPorts.DEFAULT));
      const moved = yield* read({ ALLOCO_HTTP_PORT: "8080", ALLOCO_HTTPS_PORT: "65535" });
      assert.deepStrictEqual(
        moved,
        Exit.succeed(GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 65_535 })),
      );
      for (const env of [
        { ALLOCO_HTTP_PORT: "0" },
        { ALLOCO_HTTPS_PORT: "65536" },
        { ALLOCO_HTTP_PORT: "web" },
        { ALLOCO_HTTP_PORT: "443" },
        { ALLOCO_HTTPS_PORT: "4180" },
        { ALLOCO_PORT: "8080", ALLOCO_HTTP_PORT: "8080" },
      ]) {
        const refused = yield* read(env);
        assert.isTrue(Exit.isFailure(refused), Object.entries(env).join());
      }
    }),
  );

  it.effect("routes the reserved panel to loopback first, where no tenant reaches", () =>
    Effect.gen(function* () {
      const rendered = GatewayConfig.render(
        desired({ domains: [domain("panel.example.com"), domain("play.example.com")] }),
      );
      const config = yield* parse(rendered);
      assert.deepStrictEqual(at(config, "admin"), {
        listen: `unix/${ADMIN_SOCKET}`,
        "@id": "alloco.ins_test",
      });
      const routes = routesOf(config);
      assert.deepStrictEqual(Arr.map(routes, hostsOf), [
        undefined,
        ["panel.example.com"],
        ["play.example.com"],
      ]);
      assert.deepStrictEqual(at(routes[1], "handle"), [
        {
          handler: "reverse_proxy",
          upstreams: [{ dial: `127.0.0.1:${PANEL_PORT}` }],
          stream_close_delay: "24h",
          headers: { request: { delete: FORGEABLE } },
        },
      ]);
    }),
  );

  it.effect("strips forged client-IP and proxy headers on every route it proxies", () =>
    Effect.gen(function* () {
      const tenant = yield* parse(GatewayConfig.render(desired()));
      assert.deepStrictEqual(at(routesOf(tenant)[2], "handle", 0, "headers"), {
        request: { delete: FORGEABLE },
      });
      // The panel's own proxy headers are set by Caddy, which replaces whatever a client sent.
      const proxied = yield* parse(
        GatewayConfig.render(
          desired({
            panel: {
              hostname: "panel.example.com",
              port: PANEL_PORT,
              proxyToken: Redacted.make("proxy-token"),
            },
          }),
        ),
      );
      assert.deepStrictEqual(at(routesOf(proxied)[1], "handle", 0, "headers"), {
        request: {
          delete: ["X-Real-IP", "Forwarded"],
          set: {
            [GatewayConfig.PROXY_TOKEN_HEADER]: ["proxy-token"],
            [GatewayConfig.CLIENT_IP_HEADER]: ["{http.vars.client_ip}"],
          },
        },
      });
    }),
  );

  it.effect("swaps only the token the panel proxy sets, never an overlay's same-named header", () =>
    Effect.gen(function* () {
      const header = GatewayConfig.PROXY_TOKEN_HEADER;
      const overlay = {
        handlers: [
          { handler: "headers", response: { set: { [header]: ["public"] } } },
          { handler: "static_response", headers: { [header]: ["public"] }, status_code: 200 },
          {
            handler: "reverse_proxy",
            upstreams: [{ dial: "127.0.0.1:9000" }],
            headers: { request: { set: { [header]: ["operator"] } } },
          },
        ],
      };
      const stale = Redacted.value(
        GatewayConfig.render(
          desired({
            panel: {
              hostname: "panel.example.com",
              port: PANEL_PORT,
              proxyToken: Redacted.make("old-token"),
            },
            overlay,
          }),
        ).json,
      );
      const before = yield* decodeJson(stale);
      const after = yield* decodeJson(GatewayConfig.withProxyToken(stale, Redacted.make("new")));
      const [, panel, tenant] = routesOf(after);
      assert.deepStrictEqual(at(panel, "handle", 0, "headers", "request", "set", header), ["new"]);
      assert.deepStrictEqual(tenant, routesOf(before)[2]);
      assert.deepStrictEqual(at(tenant, "handle", 1, "headers", header), ["public"]);
      // Nothing else moves: putting the panel's token back is all the swap does.
      const restored = yield* decodeJson(
        GatewayConfig.withProxyToken(GatewayConfig.canonical(after), Redacted.make("old-token")),
      );
      assert.deepStrictEqual(restored, before);
    }),
  );

  it.effect("serves only active domains, so waiting ones never reach ACME", () =>
    Effect.gen(function* () {
      const rendered = GatewayConfig.render(
        desired({
          domains: [
            domain("waiting.example.com", {
              acmeState: "waiting_for_dns",
              dnsToken: Redacted.make("x"),
            }),
            domain("*.dns.example.com", { dnsToken: Redacted.make(TOKEN) }),
            domain("play.example.com"),
          ],
        }),
      );
      const config = yield* parse(rendered);
      assert.deepStrictEqual(Arr.map(routesOf(config), hostsOf), [
        undefined,
        ["panel.example.com"],
        ["play.example.com"],
        ["*.dns.example.com"],
      ]);
      assert.deepStrictEqual(at(config, "apps", "tls", "automation", "policies"), [
        {
          subjects: ["*.dns.example.com"],
          issuers: [
            {
              module: "acme",
              challenges: { dns: { provider: { name: "cloudflare", api_token: TOKEN } } },
            },
          ],
        },
      ]);
      assert.notInclude(Redacted.value(rendered.json), "waiting.example.com");
    }),
  );

  it.effect(
    "trusts CloudflareIps for the client IP, strips the header from others, locks origins",
    () =>
      Effect.gen(function* () {
        const edge = [...TestCloudflare.V4, ...TestCloudflare.V6];
        const locked = [domain("locked.example.com", { originLock: true })];
        const config = yield* parse(GatewayConfig.render(desired({ domains: locked })));
        const server = at(config, "apps", "http", "servers", "alloco");
        assert.deepStrictEqual(at(server, "trusted_proxies"), { source: "static", ranges: edge });
        assert.deepStrictEqual(at(server, "client_ip_headers"), ["CF-Connecting-IP"]);
        const [strip, , lock, route] = routesOf(config);
        assert.deepStrictEqual(strip, {
          match: [{ not: [{ remote_ip: { ranges: edge } }] }],
          handle: [{ handler: "headers", request: { delete: ["CF-Connecting-IP"] } }],
        });
        assert.deepStrictEqual(at(lock, "match"), [
          { host: ["locked.example.com"], not: [{ remote_ip: { ranges: edge } }] },
        ]);
        assert.deepStrictEqual(at(lock, "handle"), [
          { handler: "static_response", status_code: 403, close: true },
        ]);
        assert.deepStrictEqual(hostsOf(route), ["locked.example.com"]);

        const unknown = yield* parse(
          GatewayConfig.render(desired({ cloudflare: [], domains: locked })),
        );
        const bare = at(unknown, "apps", "http", "servers", "alloco");
        assert.isUndefined(at(bare, "trusted_proxies"));
        const [stripAll, , lockAll] = routesOf(unknown);
        assert.isUndefined(at(stripAll, "match"), "without ranges every peer loses the header");
        assert.deepStrictEqual(at(lockAll, "match"), [{ host: ["locked.example.com"] }]);
      }),
  );

  it.effect(
    "answers 403 to every peer outside the known ranges on a locked origin, none known too",
    () =>
      Effect.gen(function* () {
        const edge = [...TestCloudflare.V4, ...TestCloudflare.V6];
        const domains = [
          domain("locked.example.com", { originLock: true }),
          domain("open.example.com"),
        ];
        const forbidden = { handler: "static_response", status_code: 403, close: true };
        const proxied = (config: unknown, host: string, peer: string) =>
          at(handlerFor(config, host, peer), "handler");
        const known = yield* parse(GatewayConfig.render(desired({ domains })));
        assert.deepStrictEqual(handlerFor(known, "locked.example.com", "198.51.100.7"), forbidden);
        assert.strictEqual(proxied(known, "locked.example.com", "173.245.48.1"), "reverse_proxy");
        assert.strictEqual(proxied(known, "open.example.com", "198.51.100.7"), "reverse_proxy");
        const none = yield* parse(GatewayConfig.render(desired({ cloudflare: [], domains })));
        for (const peer of ["198.51.100.7", "173.245.48.1", "2400:cb00::1"]) {
          assert.deepStrictEqual(handlerFor(none, "locked.example.com", peer), forbidden, peer);
          assert.strictEqual(proxied(none, "open.example.com", peer), "reverse_proxy");
        }
        assert.isNotEmpty(edge);
      }),
  );

  it.effect("issues the panel's certificate over DNS-01 and locks it to CloudflareIps's edge", () =>
    Effect.gen(function* () {
      const panel = {
        hostname: "panel.example.com",
        port: PANEL_PORT,
        dnsToken: Redacted.make("panel-token"),
        originLock: true,
      };
      const config = yield* parse(
        GatewayConfig.render(
          desired({
            panel,
            domains: [domain("*.example.com", { dnsToken: Redacted.make(TOKEN) })],
          }),
        ),
      );
      assert.deepStrictEqual(
        Arr.map(listOf(at(config, "apps", "tls", "automation", "policies")), (policy) => [
          at(policy, "subjects", 0),
          at(policy, "issuers", 0, "challenges", "dns", "provider", "api_token"),
        ]),
        [
          ["panel.example.com", "panel-token"],
          ["*.example.com", TOKEN],
        ],
      );
      const forbidden = { handler: "static_response", status_code: 403, close: true };
      assert.deepStrictEqual(handlerFor(config, "panel.example.com", "198.51.100.7"), forbidden);
      assert.strictEqual(
        at(handlerFor(config, "panel.example.com", "173.245.48.1"), "handler"),
        "reverse_proxy",
      );
      const open = yield* parse(
        GatewayConfig.render(desired({ panel: { ...panel, dnsToken: null, originLock: false } })),
      );
      assert.isUndefined(at(open, "apps", "tls"));
      assert.strictEqual(
        at(handlerFor(open, "panel.example.com", "198.51.100.7"), "handler"),
        "reverse_proxy",
      );
    }),
  );

  it.effect("renders and keeps each of 500 routes, in a config that grows linearly", () =>
    Effect.gen(function* () {
      const many = (count: number) =>
        Arr.map(Arr.range(0, count - 1), (index) =>
          domain(`site-${String(index).padStart(3, "0")}.example.com`, {
            upstream: { ip: "10.42.1.2", port: 10_000 + index },
          }),
        );
      const domains = many(500);
      const rendered = GatewayConfig.render(desired({ domains: Arr.reverse(domains) }));
      const config = yield* parse(rendered);
      const routes = routesOf(config).slice(2);
      assert.deepStrictEqual(
        Arr.map(routes, hostsOf),
        Arr.map(domains, ({ hostname }) => [hostname]),
      );
      assert.deepStrictEqual(
        Arr.map(routes, (route) => at(route, "handle", 0, "upstreams", 0, "dial")),
        Arr.map(domains, ({ upstream }) => `${upstream.ip}:${upstream.port}`),
      );
      const size = (count: number) =>
        Redacted.value(GatewayConfig.render(desired({ domains: many(count) })).json).length;
      const perRoute = (size(500) - size(250)) / 250;
      assert.isBelow(Math.abs(size(250) - size(1) - perRoute * 249), perRoute, "linear in routes");
      assert.isBelow(size(500), 256 * 1024, "500 domains fit a quarter mebibyte");
    }),
  );

  it("reads Caddy's re-encoding of a rendered config back to the same hash", () => {
    const rendered = GatewayConfig.render(
      desired({ domains: [domain("*.example.com", { dnsToken: Redacted.make(TOKEN) })] }),
    );
    // Caddy answers its own spelling: keys in another order, spacing, escapes.
    // oxlint-disable-next-line effecttsgo/global-json -- re-encodes a config this test rendered itself.
    const reencoded = JSON.stringify(
      // oxlint-disable-next-line effecttsgo/global-json -- parses a config this test rendered itself.
      JSON.parse(Redacted.value(rendered.json)),
      (_key, value: unknown) =>
        isRecord(value) ? Object.fromEntries(Object.entries(value).reverse()) : value,
      2,
    ).replaceAll("&", "\\u0026");
    assert.strictEqual(GatewayConfig.hashOf(reencoded), rendered.hash);
    assert.notStrictEqual(GatewayConfig.hashOf('{"apps":{}}'), rendered.hash);
    assert.isUndefined(GatewayConfig.hashOf("<html>"));
  });

  it("checks an overlay before Caddy sees it, never echoing what it holds", () => {
    const refusals: ReadonlyArray<readonly [unknown, string]> = [
      [[], "it must be a JSON object"],
      [{ admin: {} }, 'it may hold only "apps" and "handlers", not admin'],
      [{ apps: { crowdsec: "x" } }, '"apps" must map app names to JSON objects'],
      [{ apps: { tls: { automation: {} } } }, '"apps.tls.automation" belongs to alloco'],
      [{ apps: { tls: { certificates: {} } } }, '"apps.tls.certificates" belongs to alloco'],
      [{ handlers: { handler: "x" } }, '"handlers" must be a list'],
      [{ handlers: [{ handler: 1 }] }, '"handlers" must be a list'],
      [
        { handlers: [{ handler: "subroute", routes: [{ "@id": "waf", handle: [] }] }] },
        '"handlers" cannot have an "@id"',
      ],
      // Listeners, and the spellings Go's decoder folds onto alloco's fields.
      [{ apps: { http: { http_port: 8080 } } }, '"apps.http.http_port" belongs to alloco'],
      [{ apps: { http: { https_port: 8443 } } }, '"apps.http.https_port" belongs to alloco'],
      [
        { apps: { http: { Servers: {} } } },
        '"apps.http.Servers" must be spelled in plain lowercase',
      ],
      [
        { apps: { http: { ſervers: {} } } },
        '"apps.http.ſervers" must be spelled in plain lowercase',
      ],
      [{ apps: { http: { HTTP_PORT: 1 } } }, '"apps.http.HTTP_PORT" must be spelled'],
      [{ apps: { tls: { Automation: {} } } }, '"apps.tls.Automation" must be spelled'],
      [{ apps: { tls: { certificateſ: {} } } }, '"apps.tls.certificateſ" must be spelled'],
    ];
    for (const [input, refusal] of refusals) {
      const checked = GatewayConfig.checkOverlay(input);
      assert.isString(checked);
      assert.include(checked, refusal);
    }
    // Other apps keep their own spelling, and plain lowercase fields of alloco's are welcome.
    assert.isObject(
      GatewayConfig.checkOverlay({
        apps: { crowdsec: { APIKey: "x" }, http: { grace_period: "5s" }, tls: { cache: {} } },
      }),
    );
    const secret = new TextEncoder().encode('{"apps": {"crowdsec": {"api_key": "s3cret"');
    assert.strictEqual(GatewayConfig.parseOverlay(secret), "it is not valid JSON");
    assert.deepStrictEqual(GatewayConfig.parseOverlay(new TextEncoder().encode("{}")), {});
  });

  it("finds the overlay's long string values, to cut from what Caddy says of it", () => {
    assert.deepStrictEqual(
      GatewayConfig.secretsOf({
        apps: { crowdsec: { api_key: "bouncer-key-0123456789", ticker_interval: "15s" } },
        handlers: [{ handler: "appsec", nested: [{ url: "http://127.0.0.1:7422" }] }],
      }),
      ["bouncer-key-0123456789", "http://127.0.0.1:7422"],
    );
  });

  it.effect("redacts one-time credentials from every URL in the access log", () =>
    Effect.gen(function* () {
      const config = yield* parse(GatewayConfig.render(desired()));
      const encoder = at(config, "logging", "logs", "alloco", "encoder");
      assert.strictEqual(at(encoder, "format"), "filter");
      assert.deepStrictEqual(at(encoder, "wrap"), { format: "json" });
      for (const field of ["request>uri", "request>headers>Referer", "resp_headers>Location"]) {
        assert.deepStrictEqual(
          at(encoder, "fields", field),
          { filter: "regexp", regexp: GatewayConfig.SECRET_VALUE, value: "${1}REDACTED" },
          field,
        );
      }
      // Go's RE2 takes `(?i)` up front; JavaScript takes it as a flag. Only secret values go.
      const secretValue = new RegExp(GatewayConfig.SECRET_VALUE.replace("(?i)", ""), "giu");
      const redacted = (url: string) => url.replace(secretValue, "$1REDACTED");
      assert.strictEqual(
        redacted("/invite?code=abc&x=1&Code=d%zz;e&TOKEN=f#g"),
        "/invite?code=REDACTED&x=1&Code=REDACTED&TOKEN=REDACTED#g",
      );
      assert.strictEqual(
        redacted("/s?X-Amz-Signature=1&sig=2"),
        "/s?X-Amz-Signature=REDACTED&sig=REDACTED",
      );
      for (const kept of [
        "/?id=1';DROP TABLE users--&b=2&a=1",
        "/?q=%zz&z=1&a=<script>",
        "/codes?xcode=1&code_x=2&secretive=3",
      ]) {
        assert.strictEqual(redacted(kept), kept);
      }
      // Bare, Caddy autosaves it; overlaid, never.
      assert.isUndefined(at(config, "admin", "config"));
      const overlaid = yield* parse(GatewayConfig.render(desired({ overlay: { handlers: [] } })));
      assert.deepStrictEqual(at(overlaid, "admin", "config"), { persist: false });
    }),
  );

  it.effect("drops the logs of the files let go, and keeps Caddy from saving what is left", () =>
    Effect.gen(function* () {
      const rendered = Redacted.value(GatewayConfig.render(desired()).json);
      const files = GatewayConfig.logFilesOf(rendered).map(([file]) => file);
      assert.lengthOf(files, 2);
      const released = yield* decodeJson(
        GatewayConfig.withoutLogFiles(rendered, files.slice(0, 1)),
      );
      assert.lengthOf(Object.keys(Object(at(released, "logging", "logs"))), 2);
      assert.deepStrictEqual(at(released, "admin", "config"), { persist: false });
      const bare = yield* decodeJson(GatewayConfig.withoutLogFiles(rendered, files));
      assert.lengthOf(Object.keys(Object(at(bare, "logging", "logs"))), 1);
    }),
  );

  it.effect("merges an overlay under alloco's apps and before tenant proxies only", () =>
    Effect.gen(function* () {
      const handler = { handler: "appsec" };
      const overlay = GatewayConfig.checkOverlay({
        apps: { tls: { session_tickets: { disabled: true } }, crowdsec: { api_key: "k" } },
        handlers: [handler],
      });
      assert.isObject(overlay);
      const domains = [
        domain("play.example.com", { dnsToken: Redacted.make(TOKEN) }),
        domain("locked.example.com", { originLock: true }),
      ];
      const bare = yield* parse(GatewayConfig.render(desired({ domains })));
      const config = yield* parse(
        GatewayConfig.render(
          desired({ domains, overlay: typeof overlay === "string" ? undefined : overlay }),
        ),
      );
      // alloco's own apps are untouched; the overlay's sit beside them.
      assert.deepStrictEqual(
        at(config, "apps", "tls", "automation"),
        at(bare, "apps", "tls", "automation"),
      );
      assert.deepStrictEqual(at(config, "apps", "tls", "session_tickets"), { disabled: true });
      assert.deepStrictEqual(at(config, "apps", "crowdsec"), { api_key: "k" });
      const handlers = Arr.map(routesOf(config), (route) =>
        Arr.map(Arr.filter(listOf(at(route, "handle")), isRecord), (found) => found["handler"]),
      );
      assert.deepStrictEqual(handlers, [
        ["headers"],
        ["reverse_proxy"],
        ["static_response"],
        ["appsec", "reverse_proxy"],
        ["appsec", "reverse_proxy"],
      ]);
    }),
  );

  it.effect("logs certificate issuance to its own bounded file", () =>
    Effect.gen(function* () {
      const config = yield* parse(GatewayConfig.render(desired()));
      assert.deepStrictEqual(at(config, "logging", "logs", "tls"), {
        writer: {
          output: "file",
          filename: GatewayConfig.TLS_LOG,
          mode: "0644",
          roll_size_mb: 1,
          roll_keep: 1,
        },
        encoder: { format: "json" },
        include: ["tls"],
      });
      assert.deepStrictEqual(
        GatewayConfig.servedHostnames(desired({ domains: [domain("play.example.com")] })),
        ["panel.example.com", "play.example.com"],
      );
    }),
  );

  it.effect("bounds the access log to five 25 MiB files kept a week, in Caddy's JSON keys", () =>
    Effect.gen(function* () {
      const config = yield* parse(GatewayConfig.render(desired()));
      const writer = at(config, "logging", "logs", "alloco", "writer");
      assert.deepStrictEqual(writer, {
        output: "file",
        filename: GatewayConfig.ACCESS_LOG,
        mode: "0644",
        roll_size_mb: 25,
        roll_keep: 5,
        roll_keep_days: 7,
      });
      // `roll_keep_for` is Caddyfile-only: Caddy refuses a JSON config that names it.
      assert.isFalse(isRecord(writer) && Object.hasOwn(writer, "roll_keep_for"));
    }),
  );

  it.effect("renders the same bytes whatever order domains arrive in, exact names first", () =>
    Effect.gen(function* () {
      const domains = [
        domain("*.example.com", { dnsToken: Redacted.make(TOKEN) }),
        domain("b.example.com"),
        domain("a.example.com"),
      ];
      const one = GatewayConfig.render(desired({ domains }));
      const two = GatewayConfig.render(desired({ domains: Arr.reverse(domains) }));
      assert.strictEqual(one.hash, two.hash);
      assert.strictEqual(Redacted.value(one.json), Redacted.value(two.json));
      const config = yield* parse(one);
      assert.deepStrictEqual(Arr.map(routesOf(config), hostsOf).slice(2), [
        ["a.example.com"],
        ["b.example.com"],
        ["*.example.com"],
      ]);
      const moved = GatewayConfig.render(
        desired({
          domains: [domain("a.example.com", { upstream: { ip: "10.42.1.3", port: 8080 } })],
        }),
      );
      assert.notStrictEqual(moved.hash, one.hash);
      assert.deepStrictEqual(at(config, "logging", "logs", "alloco", "writer"), {
        output: "file",
        filename: "/srv/alloco/logs/gateway/access.log",
        mode: "0644",
        roll_size_mb: 25,
        roll_keep: 5,
        roll_keep_days: 7,
      });
      assert.strictEqual(
        at(config, "apps", "http", "servers", "alloco", "logs", "default_logger_name"),
        "alloco",
      );
    }),
  );
});

const PROXY = (dial: string) => ({
  handler: "reverse_proxy",
  upstreams: [{ dial }],
  stream_close_delay: "24h",
  headers: { request: { delete: FORGEABLE } },
});

/** The tenant route of `hostname`, as Caddy is sent it. */
const tenantRoute = (config: unknown, hostname: string) =>
  routesOf(config).find(
    (route) =>
      Arr.isArray(hostsOf(route)) &&
      stringsOf(hostsOf(route)).includes(hostname) &&
      at(route, "match", 0, "remote_ip") === undefined &&
      at(route, "match", 0, "not") === undefined,
  );

describe("domains/CaddyConfig routing", () => {
  it.effect("answers a redirect domain with its Location, the path kept or not", () =>
    Effect.gen(function* () {
      const config = yield* parse(
        GatewayConfig.render(
          desired({
            domains: [
              domain("example.com", {
                redirect: { to: "https://www.example.com/", status: 308, preservePath: true },
              }),
              domain("old.example.com", {
                redirect: {
                  to: "https://new.example.com/landing?from=old",
                  status: 302,
                  preservePath: false,
                },
              }),
              domain("bare.example.com", {
                redirect: { to: "HTTPS://Www.Example.com:443", status: 301, preservePath: true },
              }),
              domain("base.example.com", {
                redirect: { to: "https://www.example.com/base/", status: 307, preservePath: true },
              }),
            ],
          }),
        ),
      );
      assert.deepStrictEqual(tenantRoute(config, "example.com"), {
        match: [{ host: ["example.com"] }],
        handle: [
          {
            handler: "static_response",
            status_code: 308,
            headers: { Location: ["https://www.example.com{http.request.uri}"] },
          },
        ],
        terminal: true,
      });
      assert.deepStrictEqual(at(tenantRoute(config, "old.example.com"), "handle"), [
        {
          handler: "static_response",
          status_code: 302,
          headers: { Location: ["https://new.example.com/landing?from=old"] },
        },
      ]);
      assert.deepStrictEqual(at(tenantRoute(config, "bare.example.com"), "handle", 0, "headers"), {
        Location: ["https://www.example.com{http.request.uri}"],
      });
      assert.deepStrictEqual(at(tenantRoute(config, "base.example.com"), "handle", 0, "headers"), {
        Location: ["https://www.example.com/base{http.request.uri}"],
      });
    }),
  );

  it.effect("serves the port instead of a stored redirect the current rules refuse", () =>
    Effect.gen(function* () {
      const rendered = GatewayConfig.render(
        desired({
          domains: [
            domain("old.example.com", {
              redirect: { to: "https://{.example", status: 308, preservePath: true },
            }),
          ],
        }),
      );
      assert.notInclude(Redacted.value(rendered.json), "{.example");
      const config = yield* parse(rendered);
      assert.deepStrictEqual(at(tenantRoute(config, "old.example.com"), "handle"), [
        PROXY("10.42.1.2:8080"),
      ]);
    }),
  );

  it.effect("routes path prefixes longest first, stripping where asked, the rest to the port", () =>
    Effect.gen(function* () {
      const config = yield* parse(
        GatewayConfig.render(
          desired({
            domains: [
              domain("app.example.com", {
                paths: [
                  { path: "/api/*", upstream: { ip: "10.42.1.3", port: 3000 }, stripPrefix: true },
                  {
                    path: "/api/admin/*",
                    upstream: { ip: "10.42.1.4", port: 9000 },
                    stripPrefix: false,
                  },
                ],
              }),
            ],
          }),
        ),
      );
      assert.deepStrictEqual(tenantRoute(config, "app.example.com"), {
        match: [{ host: ["app.example.com"] }],
        handle: [
          {
            handler: "subroute",
            routes: [
              {
                match: [{ path: ["/api/admin", "/api/admin/*"] }],
                handle: [PROXY("10.42.1.4:9000")],
                terminal: true,
              },
              {
                match: [{ path: ["/api", "/api/*"] }],
                handle: [
                  { handler: "rewrite", strip_path_prefix: "/api" },
                  PROXY("10.42.1.3:3000"),
                ],
                terminal: true,
              },
              { handle: [PROXY("10.42.1.2:8080")], terminal: true },
            ],
          },
        ],
        terminal: true,
      });
    }),
  );

  it.effect("names the unit answering on its access log line, path by path", () =>
    Effect.gen(function* () {
      const tag = (unit: string) => ({
        handler: "log_append",
        key: GatewayConfig.UNIT_FIELD,
        value: unit,
      });
      const config = yield* parse(
        GatewayConfig.render(
          desired({
            domains: [
              domain("app.example.com", {
                originLock: true,
                upstream: { ip: "10.42.1.2", port: 8080, unit: "unit_web" },
                paths: [
                  {
                    path: "/api/*",
                    upstream: { ip: "10.42.1.3", port: 3000, unit: "unit_api" },
                    stripPrefix: false,
                  },
                ],
              }),
              domain("example.com", {
                upstream: { ip: "10.42.1.2", port: 8080, unit: "unit_web" },
                redirect: { to: "https://app.example.com", status: 301, preservePath: true },
              }),
            ],
          }),
        ),
      );
      const routes = at(tenantRoute(config, "app.example.com"), "handle", 0, "routes");
      assert.deepStrictEqual(at(routes, 0, "handle", 0), tag("unit_api"));
      assert.deepStrictEqual(at(routes, 1, "handle"), [tag("unit_web"), PROXY("10.42.1.2:8080")]);
      const locked = routesOf(config).find(
        (route) =>
          hostsOf(route) !== undefined &&
          stringsOf(hostsOf(route)).includes("app.example.com") &&
          at(route, "match", 0, "not") !== undefined,
      );
      assert.deepStrictEqual(at(locked, "handle", 0), tag("unit_web"), "an origin-lock refusal");
      assert.deepStrictEqual(at(tenantRoute(config, "example.com"), "handle", 0), tag("unit_web"));
    }),
  );

  it.effect("keeps origin lock and the overlay in front of redirects and routes alike", () =>
    Effect.gen(function* () {
      const overlay = { handlers: [{ handler: "encode", encodings: { gzip: {} } }] };
      const config = yield* parse(
        GatewayConfig.render(
          desired({
            overlay,
            domains: [
              domain("app.example.com", {
                originLock: true,
                paths: [
                  { path: "/api/*", upstream: { ip: "10.42.1.3", port: 3000 }, stripPrefix: false },
                ],
              }),
              domain("example.com", {
                originLock: true,
                redirect: { to: "https://app.example.com", status: 301, preservePath: true },
              }),
              domain("plain.example.com"),
            ],
          }),
        ),
      );
      for (const hostname of ["app.example.com", "example.com"]) {
        assert.deepInclude(
          handlerFor(config, hostname, "203.0.113.7"),
          { handler: "static_response", status_code: 403, close: true },
          `${hostname} refuses a peer outside CloudflareIps`,
        );
        const edge = "173.245.48.7";
        const handle = listOf(at(tenantRoute(config, hostname), "handle"));
        assert.deepStrictEqual(handle[0], overlay.handlers[0], "the overlay runs first");
        assert.strictEqual(handlerFor(config, hostname, edge), handle.at(-1));
      }
      assert.strictEqual(
        at(tenantRoute(config, "example.com"), "handle", 1, "handler"),
        "static_response",
      );
      assert.strictEqual(
        at(tenantRoute(config, "app.example.com"), "handle", 1, "handler"),
        "subroute",
      );
      assert.deepStrictEqual(
        at(tenantRoute(config, "plain.example.com"), "handle", 1),
        PROXY("10.42.1.2:8080"),
        "a plain domain keeps its single proxy",
      );
    }),
  );

  it.effect("renders the same bytes whatever order a domain's routes arrive in", () =>
    Effect.sync(() => {
      const paths: ReadonlyArray<GatewayConfig.PathRoute> = [
        { path: "/b/*", upstream: { ip: "10.42.1.3", port: 1 }, stripPrefix: false },
        { path: "/a/*", upstream: { ip: "10.42.1.4", port: 2 }, stripPrefix: true },
        { path: "/a/b/*", upstream: { ip: "10.42.1.5", port: 3 }, stripPrefix: false },
      ];
      const one = GatewayConfig.render(desired({ domains: [domain("x.example.com", { paths })] }));
      const two = GatewayConfig.render(
        desired({ domains: [domain("x.example.com", { paths: Arr.reverse(paths) })] }),
      );
      assert.strictEqual(one.hash, two.hash);
      const none = GatewayConfig.render(
        desired({ domains: [domain("x.example.com", { paths: [] })] }),
      );
      const plain = GatewayConfig.render(desired({ domains: [domain("x.example.com")] }));
      assert.strictEqual(none.hash, plain.hash, "no routes renders as a plain domain");
    }),
  );
});
