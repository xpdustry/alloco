import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as GatewayConfig from "./CaddyConfig.ts";
import * as CloudflareIps from "./CloudflareIps.ts";
import * as FakeCaddy from "./FakeCaddy.ts";
import * as GatewayPorts from "./GatewayPorts.ts";
import * as TestCloudflare from "./TestCloudflare.ts";

const EDGE = [...TestCloudflare.V4, ...TestCloudflare.V6];
const EDGE_PEER = "173.245.48.1";
const STRANGER = "198.51.100.7";

const decodeConfig = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

const { at, listOf, routesOf } = FakeCaddy;
const stringsOf = (value: unknown) => Arr.filter(listOf(value), Predicate.isString);

const upstream = (last: number, port = 8080) => ({
  ip: `10.42.1.${last}`,
  port,
  unit: `unt_${last}`,
});

const domain = (
  hostname: string,
  overrides: Partial<GatewayConfig.DomainRoute> = {},
): GatewayConfig.DomainRoute => ({
  hostname,
  upstream: upstream(2),
  redirect: null,
  paths: [],
  dnsToken: null,
  originLock: false,
  ...overrides,
});

const PANEL = {
  hostname: "panel.example.com",
  port: 4100,
  proxyToken: Redacted.make("proxy-token"),
  dnsToken: null,
  originLock: false,
};

const render = (overrides: Partial<GatewayConfig.Desired> = {}) =>
  GatewayConfig.render({
    adminSocket: "/run/admin.sock",
    panel: PANEL,
    cloudflare: EDGE,
    domains: [],
    accessLog: GatewayConfig.ACCESS_LOG,
    tlsLog: GatewayConfig.TLS_LOG,
    ...overrides,
  });

const configOf = (overrides: Partial<GatewayConfig.Desired> = {}) =>
  Option.getOrThrow(decodeConfig(Redacted.value(render(overrides).json)));

const serverOf = (config: unknown) => at(config, "apps", "http", "servers", "alloco");

/** One matcher set as Caddy evaluates it: every matcher in it holds. */
const matches = (set: unknown, host: string, peer: string): boolean =>
  Object.entries(Predicate.isReadonlyObject(set) ? set : {}).every(([matcher, value]) => {
    if (matcher === "host") return stringsOf(value).includes(host);
    if (matcher === "remote_ip")
      return CloudflareIps.contains(stringsOf(at(value, "ranges")), peer);
    if (matcher === "not") return !listOf(value).some((inner) => matches(inner, host, peer));
    throw new Error(`no evaluator for the ${matcher} matcher`);
  });

/** What Caddy runs for a request to `host` from `peer`: the first terminal route that matches. */
const answerTo = (config: unknown, host: string, peer = STRANGER) =>
  at(
    routesOf(config).find(
      (route) =>
        at(route, "terminal") === true &&
        listOf(at(route, "match")).some((set) => matches(set, host, peer)),
    ),
    "handle",
  );

const tag = (last: number) => ({ handler: "log_append", key: "alloco_unit", value: `unt_${last}` });
const proxy = (last: number, port = 8080) => ({
  handler: "reverse_proxy",
  upstreams: [{ dial: `10.42.1.${last}:${port}` }],
  stream_close_delay: "24h",
  headers: {
    request: { delete: ["X-Real-IP", "Forwarded", "X-Alloco-Proxy", "X-Alloco-Client-Ip"] },
  },
});
const forbidden = { handler: "static_response", status_code: 403, close: true };
const redirect = (status: number, location: string) => [
  tag(2),
  { handler: "static_response", status_code: status, headers: { Location: [location] } },
];

describe("domains/CaddyConfig", () => {
  it("sends the panel's requests to loopback with a proxy token no client can forge", () => {
    const config = configOf({ domains: [domain("panel.example.com"), domain("a.example.com")] });
    assert.deepStrictEqual(at(config, "admin"), { listen: "unix//run/admin.sock" });
    assert.deepStrictEqual(answerTo(config, "panel.example.com"), [
      {
        handler: "reverse_proxy",
        upstreams: [{ dial: "127.0.0.1:4100" }],
        stream_close_delay: "24h",
        headers: {
          request: {
            delete: ["X-Real-IP", "Forwarded"],
            set: {
              "X-Alloco-Proxy": ["proxy-token"],
              "X-Alloco-Client-Ip": ["{http.vars.client_ip}"],
            },
          },
        },
      },
    ]);
    assert.deepStrictEqual(answerTo(config, "a.example.com"), [tag(2), proxy(2)]);
    assert.lengthOf(routesOf(config), 3, "a domain at the panel's name gets no route");
  });

  it("asks CrowdSec first on every domain, path and redirect, and on the panel only when told to", () => {
    const domains = [
      domain("app.example.com", {
        paths: [{ path: "/api/*", upstream: upstream(3), stripPrefix: true }],
      }),
      domain("moved.example.com", {
        redirect: { to: "https://example.com", status: 301, preservePath: false },
      }),
      domain("locked.example.com", { originLock: true }),
    ];
    const crowdsec = {
      url: "http://127.0.0.1:8080",
      key: Redacted.make("bouncer-key"),
      guardPanel: false,
      appsecUrl: null,
    };
    const off = configOf({ domains });
    const on = configOf({ domains, crowdsec });
    assert.notInclude(GatewayConfig.canonical(off), "crowdsec");
    assert.deepStrictEqual(at(on, "apps", "crowdsec"), {
      api_url: "http://127.0.0.1:8080",
      api_key: "bouncer-key",
      ticker_interval: "10s",
    });
    const guard = { handler: "crowdsec" };
    assert.deepStrictEqual(
      answerTo(on, "panel.example.com"),
      answerTo(off, "panel.example.com"),
      "a wrong ban never locks the admin out",
    );
    assert.deepStrictEqual(answerTo(on, "locked.example.com", EDGE_PEER), [
      tag(2),
      guard,
      proxy(2),
    ]);
    const [tagged, target] = redirect(301, "https://example.com");
    assert.deepStrictEqual(answerTo(on, "moved.example.com"), [tagged, guard, target]);
    const routes = listOf(at(answerTo(on, "app.example.com"), 0, "routes"));
    assert.deepStrictEqual(
      routes.map((route) => at(route, "handle")),
      [
        [{ handler: "rewrite", strip_path_prefix: "/api" }, tag(3), guard, proxy(3)],
        [tag(2), guard, proxy(2)],
      ],
    );

    const appsecUrl = "http://127.0.0.1:7422";
    const all = configOf({ domains, crowdsec: { ...crowdsec, guardPanel: true, appsecUrl } });
    assert.deepStrictEqual(answerTo(all, "panel.example.com"), [
      guard,
      ...listOf(answerTo(off, "panel.example.com")),
    ]);
    assert.deepStrictEqual(answerTo(all, "locked.example.com", EDGE_PEER), [
      tag(2),
      guard,
      { handler: "appsec" },
      proxy(2),
    ]);
    assert.strictEqual(at(all, "apps", "crowdsec", "appsec_url"), appsecUrl);
    assert.isTrue(at(all, "apps", "crowdsec", "appsec_fail_open"));
  });

  it("answers 403 outside Cloudflare on a locked origin, to everybody while no range is known", () => {
    const wanted = {
      panel: { ...PANEL, originLock: true },
      domains: [
        domain("locked.example.com", { originLock: true, paths: [] }),
        domain("moved.example.com", {
          originLock: true,
          redirect: { to: "https://example.com", status: 301, preservePath: false },
        }),
        domain("open.example.com"),
      ],
    };
    const known = configOf(wanted);
    const unknown = configOf({ ...wanted, cloudflare: [] });
    for (const host of ["locked.example.com", "moved.example.com"]) {
      assert.deepStrictEqual(answerTo(known, host), [tag(2), forbidden]);
      assert.deepStrictEqual(answerTo(unknown, host, EDGE_PEER), [tag(2), forbidden]);
    }
    assert.deepStrictEqual(answerTo(known, "locked.example.com", EDGE_PEER), [tag(2), proxy(2)]);
    assert.deepStrictEqual(answerTo(known, "panel.example.com"), [forbidden]);
    assert.notDeepEqual(answerTo(known, "panel.example.com", EDGE_PEER), [forbidden]);
    assert.deepStrictEqual(answerTo(unknown, "open.example.com"), [tag(2), proxy(2)]);
  });

  it("takes the client's address from Cloudflare alone", () => {
    const strip = { handler: "headers", request: { delete: ["CF-Connecting-IP"] } };
    const known = configOf();
    assert.deepStrictEqual(at(serverOf(known), "trusted_proxies"), {
      source: "static",
      ranges: EDGE,
    });
    assert.deepStrictEqual(at(serverOf(known), "client_ip_headers"), ["CF-Connecting-IP"]);
    assert.deepStrictEqual(routesOf(known)[0], {
      match: [{ not: [{ remote_ip: { ranges: EDGE } }] }],
      handle: [strip],
    });
    const unknown = configOf({ cloudflare: [] });
    assert.isUndefined(at(serverOf(unknown), "trusted_proxies"));
    assert.deepStrictEqual(routesOf(unknown)[0], { handle: [strip] });
  });

  it("proves names over DNS only where a token was given", () => {
    const policy = (name: string, token: string) => ({
      subjects: [name],
      issuers: [
        {
          module: "acme",
          challenges: { dns: { provider: { name: "cloudflare", api_token: token } } },
        },
      ],
    });
    const config = configOf({
      panel: { ...PANEL, dnsToken: Redacted.make("panel-token") },
      domains: [
        domain("*.example.com", { dnsToken: Redacted.make("zone-token") }),
        domain("a.org"),
      ],
    });
    assert.deepStrictEqual(at(config, "apps", "tls", "automation", "policies"), [
      policy("panel.example.com", "panel-token"),
      policy("*.example.com", "zone-token"),
    ]);
    assert.isUndefined(at(configOf({ domains: [domain("a.org")] }), "apps", "tls"));
  });

  it("redirects a domain, but serves its port when today's rules refuse the redirect", () => {
    const to = (target: string, status: 301 | 302 | 307 | 308, preservePath: boolean) =>
      answerTo(
        configOf({
          domains: [domain("x.org", { redirect: { to: target, status, preservePath } })],
        }),
        "x.org",
      );
    assert.deepStrictEqual(
      [
        to("https://www.example.com/", 308, true),
        to("https://new.example.com/landing?from=old", 302, false),
        to("HTTPS://Www.Example.com:443", 301, true),
        to("https://www.example.com/base/", 307, true),
        to("https://{.example", 308, true),
      ],
      [
        redirect(308, "https://www.example.com{http.request.uri}"),
        redirect(302, "https://new.example.com/landing?from=old"),
        redirect(301, "https://www.example.com{http.request.uri}"),
        redirect(307, "https://www.example.com/base{http.request.uri}"),
        [tag(2), proxy(2)],
      ],
    );
  });

  it("routes the longest path prefix first, and the rest to the domain's port", () => {
    const paths = [
      { path: "/api/*", upstream: upstream(3, 3000), stripPrefix: true },
      { path: "/api/admin/*", upstream: upstream(4, 9000), stripPrefix: false },
    ];
    assert.deepStrictEqual(
      answerTo(configOf({ domains: [domain("app.org", { paths })] }), "app.org"),
      [
        {
          handler: "subroute",
          routes: [
            {
              match: [{ path: ["/api/admin", "/api/admin/*"] }],
              handle: [tag(4), proxy(4, 9000)],
              terminal: true,
            },
            {
              match: [{ path: ["/api", "/api/*"] }],
              handle: [{ handler: "rewrite", strip_path_prefix: "/api" }, tag(3), proxy(3, 3000)],
              terminal: true,
            },
            { handle: [tag(2), proxy(2)], terminal: true },
          ],
        },
      ],
    );
  });

  it("renders the same bytes in any order, exact names first, and knows them from Caddy's spelling", () => {
    const paths = Arr.map(["/b/*", "/a/*", "/a/b/*"], (path, index) => ({
      path,
      upstream: upstream(index + 3),
      stripPrefix: false,
    }));
    const domains = [
      domain("*.example.com", { dnsToken: Redacted.make("a&b") }),
      domain("b.example.com", { paths }),
      domain("a.example.com"),
    ];
    const one = render({ domains });
    const two = render({
      domains: [
        domain("b.example.com", { paths: Arr.reverse(paths) }),
        ...Arr.reverse(domains).filter(({ hostname }) => hostname !== "b.example.com"),
      ],
    });
    assert.strictEqual(Redacted.value(one.json), Redacted.value(two.json));
    const hosts = Arr.map(routesOf(configOf({ domains })), (route) =>
      at(route, "match", 0, "host", 0),
    );
    assert.deepStrictEqual(hosts.slice(2), ["a.example.com", "b.example.com", "*.example.com"]);

    // oxlint-disable-next-line effecttsgo/global-json -- spells a config this test rendered as Caddy does.
    const respelled = JSON.stringify(
      configOf({ domains }),
      (_key, value: unknown) =>
        Predicate.isReadonlyObject(value) && !Arr.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse())
          : value,
      2,
    ).replaceAll("&", "\\u0026");
    assert.strictEqual(GatewayConfig.hashOf(respelled), one.hash);
    assert.notStrictEqual(GatewayConfig.hashOf('{"apps":{}}'), one.hash);
    assert.isUndefined(GatewayConfig.hashOf("<html>"));
  });

  it("keeps one-time credentials out of the access log, and bounds both logs", () => {
    const logs = at(configOf(), "logging", "logs");
    const file = (filename: string, roll: Record<string, number>) => ({
      output: "file",
      filename: `/srv/alloco/logs/gateway/${filename}`,
      mode: "0644",
      ...roll,
    });
    const filter = {
      filter: "regexp",
      regexp: GatewayConfig.SECRET_VALUE,
      value: "${1}REDACTED",
    };
    assert.deepStrictEqual(logs, {
      default: { exclude: ["http.log.access.alloco"] },
      alloco: {
        writer: file("access.log", { roll_size_mb: 25, roll_keep: 5, roll_keep_days: 7 }),
        encoder: {
          format: "filter",
          wrap: { format: "json" },
          fields: {
            "request>uri": filter,
            "request>headers>Referer": filter,
            "resp_headers>Location": filter,
          },
        },
        include: ["http.log.access.alloco"],
      },
      tls: {
        writer: file("tls.log", { roll_size_mb: 1, roll_keep: 1 }),
        encoder: { format: "json" },
        include: ["tls"],
      },
    });
    // Go's RE2 takes `(?i)` up front, JavaScript takes it as a flag.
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
      "/?id=1';DROP TABLE users--&b=2",
      "/?q=%zz&a=<script>",
      "/codes?xcode=1&code_x=2",
    ]) {
      assert.strictEqual(redacted(kept), kept);
    }
  });

  it("listens on other ports when told to, and names the HTTPS one in its redirects", () => {
    const shapeOf = (httpPort: number, httpsPort: number) => {
      const config = configOf({
        gatewayPorts: GatewayPorts.GatewayPorts.make({ httpPort, httpsPort }),
        domains: [domain("*.example.com")],
      });
      return {
        http: at(config, "apps", "http", "http_port"),
        https: at(config, "apps", "http", "https_port"),
        listen: at(serverOf(config), "listen", 0),
        automatic: at(serverOf(config), "automatic_https", "disable_redirects"),
        redirect: at(config, "apps", "http", "servers", "alloco-redirect"),
      };
    };
    const none = { http: undefined, https: undefined, automatic: undefined, redirect: undefined };
    assert.deepStrictEqual(shapeOf(80, 443), { ...none, listen: ":443" });
    assert.deepStrictEqual(shapeOf(8080, 443), { ...none, http: 8080, listen: ":443" });
    assert.deepStrictEqual(shapeOf(8080, 8443), {
      http: 8080,
      https: 8443,
      listen: ":8443",
      automatic: true,
      redirect: {
        listen: [":8080"],
        routes: [
          {
            match: [{ host: ["panel.example.com", "*.example.com"] }],
            handle: [
              {
                handler: "static_response",
                status_code: 308,
                headers: { Location: ["https://{http.request.host}:8443{http.request.uri}"] },
                close: true,
              },
            ],
            terminal: true,
          },
        ],
      },
    });
  });

  it.effect("reads the gateway's ports, and refuses one out of range or used twice", () =>
    Effect.gen(function* () {
      const read = (env: Readonly<Record<string, string>>) =>
        GatewayPorts.config.pipe(
          Effect.option,
          Effect.map(Option.getOrNull),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        );
      const unset = yield* read({});
      assert.deepStrictEqual(unset, GatewayPorts.DEFAULT);
      const moved = yield* read({ ALLOCO_HTTP_PORT: "8080", ALLOCO_HTTPS_PORT: "65535" });
      const ports = GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 65_535 });
      assert.deepStrictEqual(moved, ports);
      for (const env of [
        { ALLOCO_HTTP_PORT: "0" },
        { ALLOCO_HTTPS_PORT: "65536" },
        { ALLOCO_HTTP_PORT: "web" },
        { ALLOCO_HTTP_PORT: "443" },
        { ALLOCO_HTTPS_PORT: "4180" },
        { ALLOCO_PORT: "8080", ALLOCO_HTTP_PORT: "8080" },
      ]) {
        const refused = yield* read(env);
        assert.isNull(refused, Object.entries(env).join());
      }
    }),
  );
});
