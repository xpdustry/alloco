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
      const first = { id: "rec-a", type: "A", name: "play.example.com", comment: "alloco dnr_x" };
      const last = { ...first, id: "rec-b" };
      const cloudflare = scripted([
        ok([{ id: "zone-1", name: "example.com", status: "active" }]),
        { status: 200, body: { ...ok([first]).body, result_info: { total_pages: 2 } } },
        ok([last]),
        ok({ id: "rec-txt", type: "TXT", name: "_alloco-verify.play.example.com" }),
        ok({
          id: "rec-txt",
          type: "TXT",
          name: "_alloco-verify.play.example.com",
          content: '"alloco-verify=abc"',
          proxied: false,
        }),
        ok({ id: "rec-a", type: "A", name: "play.example.com", content: "203.0.113.7" }),
        ok({ id: "rec-txt" }),
        ok({ id: "rec-txt" }),
      ]);
      yield* Effect.gen(function* () {
        const dns = yield* CloudflareDns;
        const zone = yield* dns.findZone(TOKEN, "example.com");
        assert.strictEqual(zone, "zone-1");
        const found = yield* dns.listRecords(TOKEN, zone, "play.example.com");
        assert.deepStrictEqual(found, [first, last]);
        const txt = {
          type: "TXT" as const,
          name: "_alloco-verify.play.example.com",
          content: '"alloco-verify=abc"',
          proxied: false,
          comment: "alloco dnr_y",
        };
        const id = yield* dns.createRecord(TOKEN, zone, txt);
        assert.strictEqual(id, "rec-txt");
        const live = yield* dns.readRecord(TOKEN, zone, id);
        assert.deepStrictEqual(live, {
          comment: null,
          type: "TXT",
          name: "_alloco-verify.play.example.com",
          content: '"alloco-verify=abc"',
          proxied: false,
        });
        const address = yield* dns.readRecord(TOKEN, zone, "rec-a");
        assert.deepStrictEqual(address, {
          comment: null,
          type: "A",
          name: "play.example.com",
          content: "203.0.113.7",
          proxied: false,
        });
        yield* dns.updateRecord(TOKEN, zone, id, { ...txt, content: '"alloco-verify=def"' });
        yield* dns.deleteRecord(TOKEN, zone, id);
      }).pipe(Effect.provide(cloudflare.layer));

      assert.deepStrictEqual(
        cloudflare.seen.map(({ method, url }) => `${method} ${url}`),
        [
          `GET ${BASE}/zones?name=example.com&per_page=5`,
          `GET ${BASE}/zones/zone-1/dns_records?name.exact=play.example.com&per_page=100&page=1`,
          `GET ${BASE}/zones/zone-1/dns_records?name.exact=play.example.com&per_page=100&page=2`,
          `POST ${BASE}/zones/zone-1/dns_records`,
          `GET ${BASE}/zones/zone-1/dns_records/rec-txt`,
          `GET ${BASE}/zones/zone-1/dns_records/rec-a`,
          `PATCH ${BASE}/zones/zone-1/dns_records/rec-txt`,
          `DELETE ${BASE}/zones/zone-1/dns_records/rec-txt`,
        ],
      );
      assert.isTrue(cloudflare.seen.every((sent) => sent.authorization === "Bearer cf-token"));
      assert.deepStrictEqual(cloudflare.seen[3]?.body, {
        type: "TXT",
        name: "_alloco-verify.play.example.com",
        content: '"alloco-verify=abc"',
        ttl: 1,
        proxied: false,
        comment: "alloco dnr_y",
      });
    }),
  );

  it.effect("fails with Cloudflare's status and words, and 404 for a zone it cannot see", () =>
    Effect.gen(function* () {
      const cloudflare = scripted([
        ok([]),
        {
          status: 403,
          body: {
            success: false,
            errors: [{ code: 10_000, message: "Authentication error" }],
            messages: [],
            result: null,
          },
        },
        {
          status: 404,
          body: { success: false, errors: [{ code: 81_044, message: "Record does not exist." }] },
        },
        {
          status: 404,
          body: { success: false, errors: [{ code: 81_044, message: "Record does not exist." }] },
        },
      ]);
      const [missing, refused, gone, unread] = yield* Effect.gen(function* () {
        const dns = yield* CloudflareDns;
        return yield* Effect.all(
          [
            Effect.flip(dns.findZone(TOKEN, "example.com")),
            Effect.flip(dns.listRecords(TOKEN, "zone-1", "play.example.com")),
            Effect.flip(dns.deleteRecord(TOKEN, "zone-1", "rec-1")),
            Effect.flip(dns.readRecord(TOKEN, "zone-1", "rec-1")),
          ],
          { concurrency: 1 },
        );
      }).pipe(Effect.provide(cloudflare.layer));
      assert.deepInclude(missing, {
        status: 404,
        detail: "the token sees no zone named example.com",
      });
      assert.deepInclude(refused, { status: 403, detail: "Authentication error (10000)" });
      assert.deepInclude(gone, { status: 404, detail: "Record does not exist. (81044)" });
      assert.deepInclude(unread, { status: 404, detail: "Record does not exist. (81044)" });
    }),
  );
});
