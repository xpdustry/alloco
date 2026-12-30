/**
 * The CrowdSec whose bans the gateway enforces. Caddy pulls its decisions by itself; the node only
 * asks whether the Local API answers and takes the key.
 */
import { Ids, VERSION } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import { Caddy } from "./Caddy.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import { type GatewayStatus, stateOf } from "./GatewayStatus.ts";

/** As the node settings store it. */
export const Stored = Schema.Struct({
  url: Schema.String,
  key: Ids.SecretVersionId,
  guardPanel: Schema.Boolean,
  appsecUrl: Schema.NullOr(Schema.String),
});
export type Stored = typeof Stored.Type;

const Row = Schema.Struct({ crowdsec: Schema.NullOr(Schema.fromJsonString(Stored)) });

export const read = ReadSql.use((sql) =>
  sql`
    SELECT json_extract(node_settings_json, '$.crowdsec') AS crowdsec
    FROM installation WHERE singleton = 1
  `.pipe(Rows.one(Row)),
).pipe(Effect.map(({ crowdsec }) => crowdsec));

export type State =
  | { readonly state: "off" }
  | {
      readonly state: "working";
      readonly url: string;
      readonly guardPanel: boolean;
      readonly appsecUrl: string | null;
    }
  | { readonly state: "unreachable"; readonly url: string; readonly reason: string }
  | { readonly state: "key_refused"; readonly url: string }
  | { readonly state: "key_unreadable" }
  /** Bans work, but nothing inspects requests. */
  | { readonly state: "appsec_failing"; readonly url: string; readonly reason: string }
  /** Cloudflare's networks were never fetched, so a ban could refuse everybody behind it. */
  | { readonly state: "networks_unknown" }
  /** The gateway does not run it yet, or has not had the bans. */
  | { readonly state: "waiting"; readonly reason: string }
  /** Caddy refused the configuration with CrowdSec in it, and serves without. */
  | { readonly state: "gateway_refused"; readonly reason: string };

/** Whether Caddy refused a config because its build does not have the module. */
export const lacksModule = (detail: string) =>
  /unknown module: (?:http\.handlers\.)?(?:crowdsec|appsec)/u.test(detail);

/** Under what Node › Health gives a live check. */
const TIMEOUT = Duration.seconds(2);
/** Of RFC 5737's documentation network, so nobody's. */
const NOBODY = "192.0.2.1";
const USER_AGENT = `alloco/${VERSION}`;

const make = Effect.gen(function* () {
  const caddy = yield* Caddy;
  const client = yield* HttpClient.HttpClient;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;

  /** The status it answers with, or why there is none. */
  const statusOf = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.map(({ status }) => status),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.succeed(`no answer in ${Duration.format(TIMEOUT)}`),
      }),
      Effect.orElseSucceed(() => "the connection failed"),
    );
  const reasonOf = (answer: number | string) =>
    Predicate.isString(answer) ? answer : `it answered HTTP ${answer}`;

  /**
   * Asks with HEAD. CrowdSec keeps one `last_pull` for each key, from which it answers Caddy's next
   * pull: a GET of `/v1/decisions` can move it too, and Caddy would then miss bans that ended.
   */
  const askBans = ({ url }: Stored, key: Redacted.Redacted<string>) =>
    statusOf(
      HttpClientRequest.head(`${url}/v1/decisions`, {
        urlParams: { ip: NOBODY },
        headers: { "x-api-key": Redacted.value(key), "user-agent": USER_AGENT },
      }),
    ).pipe(
      Effect.map((answer): State | null => {
        if (answer === 200) return null;
        return answer === 401 || answer === 403
          ? { state: "key_refused", url }
          : { state: "unreachable", url, reason: reasonOf(answer) };
      }),
    );

  /** Has it inspect a harmless request. */
  const askAppsec = (url: string, key: Redacted.Redacted<string>) =>
    statusOf(
      HttpClientRequest.get(url, {
        headers: {
          "x-crowdsec-appsec-api-key": Redacted.value(key),
          "x-crowdsec-appsec-ip": NOBODY,
          "x-crowdsec-appsec-uri": "/",
          "x-crowdsec-appsec-host": "alloco.invalid",
          "x-crowdsec-appsec-verb": "GET",
          "x-crowdsec-appsec-user-agent": USER_AGENT,
        },
      }),
    ).pipe(
      Effect.map((answer): State | null => {
        // 403 is its verdict on the request, so it works.
        if (answer === 200 || answer === 403) return null;
        const reason = answer === 401 ? "it refuses the bouncer key" : reasonOf(answer);
        return { state: "appsec_failing", url, reason };
      }),
    );

  return {
    state: Effect.fn("CrowdSec.state")(function* (gateway: GatewayStatus) {
      const { stored, networks } = yield* readDb.read(
        Effect.zipWith(read, GatewaySettings.read, (stored, { settings }) => ({
          stored,
          networks: settings.cloudflare,
        })),
      );
      if (stored === null) return { state: "off" } satisfies State;
      const { crowdsec: used, crowdsecRefused: refused } = gateway;
      if (refused !== null) {
        return { state: "gateway_refused", reason: refused.detail } satisfies State;
      }
      const key = yield* Effect.option(secrets.decryptVersion(stored.key));
      if (Option.isNone(key)) return { state: "key_unreadable" } satisfies State;
      const problem = yield* askBans(stored, key.value);
      if (problem !== null) return problem;
      if (networks === null) return { state: "networks_unknown" } satisfies State;
      if (stateOf(gateway) !== "synced" || !Equal.equals(used, stored)) {
        return {
          state: "waiting",
          reason: "The gateway has not applied the configuration with CrowdSec yet.",
        } satisfies State;
      }
      const hasBans = yield* caddy.hasBans.pipe(
        Effect.timeout(TIMEOUT),
        Effect.orElseSucceed(() => false),
      );
      if (!hasBans) {
        return {
          state: "waiting",
          reason: "The gateway has not received CrowdSec's bans yet.",
        } satisfies State;
      }
      const { url, guardPanel, appsecUrl } = stored;
      const unread = appsecUrl === null ? null : yield* askAppsec(appsecUrl, key.value);
      return unread ?? ({ state: "working", url, guardPanel, appsecUrl } satisfies State);
    }),
  };
});

export class CrowdSec extends Context.Service<CrowdSec>()("alloco/domains/CrowdSec", { make }) {}

/** Reaches the host's own loopback, where CrowdSec usually listens. */
export const layer = Layer.effect(CrowdSec, make).pipe(Layer.provide(Layer.fresh(Client.layer)));
