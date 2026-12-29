import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CloudflareDns, layer } from "./CloudflareDns.ts";

const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

const BASE = "https://cloudflare.test/client/v4";
const TOKEN = Redacted.make("cf-token");

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** Answers each request with the next scripted reply and records what was sent. */
const scripted = (replies: ReadonlyArray<{ readonly status: number; readonly body: unknown }>) => {
  const seen: Array<Seen> = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* Effect.orDie(HttpClientRequest.toWeb(request));
      const text = yield* Effect.promise(() => web.text());
      const body = text === "" ? undefined : yield* Effect.orDie(decodeJson(text));
      seen.push({
        method: web.method,
        url: decodeURIComponent(web.url),
        authorization: web.headers.get("authorization") ?? undefined,
        body,
      });
      const reply = replies[seen.length - 1] ?? { status: 500, body: {} };
      const answer = { status: reply.status, text: yield* Effect.orDie(encodeJson(reply.body)) };
      return HttpClientResponse.fromWeb(
        request,
        new Response(answer.text, { status: answer.status }),
      );
    }),
  );
  return {
    seen,
    layer: layer({ baseUrl: BASE }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    ),
  };
};

const ok = (result: unknown) => ({
  status: 200,
  body: { success: true, errors: [], messages: [], result, result_info: null },
});

describe("domains/CloudflareDns", () => {
  it.effect("speaks Cloudflare's v4 zones and dns_records shapes", () =>
    Effect.gen(function* () {
      const live = { id: "rec-a", type: "A", name: "play.example.com", content: "203.0.113.7" };
      const txt = {
        type: "TXT" as const,
        name: "_alloco-verify.play.example.com",
        content: '"alloco-verify=abc"',
        proxied: false,
        comment: "alloco dnr_y",
      };
      const cloudflare = scripted([
        ok([{ id: "zone-1", name: "example.com", status: "active" }]),
        { status: 200, body: { ...ok([live]).body, result_info: { total_pages: 2 } } },
        { status: 200, body: { ...ok([]).body, result_info: { total_pages: 2 } } },
        ok({ ...txt, id: "rec-txt" }),
        ok({ ...txt, id: "rec-txt" }),
        ok({ id: "rec-txt" }),
      ]);
      yield* Effect.gen(function* () {
        const dns = yield* CloudflareDns;
        const zone = yield* dns.readZone(TOKEN, "example.com");
        assert.deepStrictEqual(zone, { id: "zone-1", name: "example.com", status: "active" });
        const found = yield* dns.listRecords(TOKEN, zone.id);
        assert.deepStrictEqual(found, [live]);
        const { id } = yield* dns.createRecord(TOKEN, zone.id, txt);
        yield* dns.updateRecord(TOKEN, zone.id, id, txt);
        yield* dns.deleteRecord(TOKEN, zone.id, id);
      }).pipe(Effect.provide(cloudflare.layer));

      assert.deepStrictEqual(
        cloudflare.seen.map(({ method, url }) => `${method} ${url}`),
        [
          `GET ${BASE}/zones?name=example.com&per_page=5`,
          `GET ${BASE}/zones/zone-1/dns_records?per_page=500&page=1`,
          `GET ${BASE}/zones/zone-1/dns_records?per_page=500&page=2`,
          `POST ${BASE}/zones/zone-1/dns_records`,
          `PATCH ${BASE}/zones/zone-1/dns_records/rec-txt`,
          `DELETE ${BASE}/zones/zone-1/dns_records/rec-txt`,
        ],
      );
      assert.isTrue(cloudflare.seen.every((sent) => sent.authorization === "Bearer cf-token"));
      assert.deepStrictEqual(cloudflare.seen[3]?.body, { ...txt, ttl: 1 });
    }),
  );

  it.effect("fails with Cloudflare's status and words, and 404 for a zone it cannot see", () =>
    Effect.gen(function* () {
      const errors = [{ code: 10_000, message: "Authentication error" }];
      const cloudflare = scripted([
        ok([]),
        { status: 403, body: { success: false, errors, messages: [], result: null } },
      ]);
      const [missing, refused] = yield* CloudflareDns.use((dns) =>
        Effect.all(
          [
            Effect.flip(dns.readZone(TOKEN, "example.com")),
            Effect.flip(dns.listRecords(TOKEN, "zone-1")),
          ],
          { concurrency: 1 },
        ),
      ).pipe(Effect.provide(cloudflare.layer));
      assert.deepInclude(missing, {
        status: 404,
        detail: "the token sees no zone named example.com",
      });
      assert.deepInclude(refused, { status: 403, detail: "Authentication error (10000)" });
    }),
  );
});
