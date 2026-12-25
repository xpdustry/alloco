import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";

import { canonical, parse } from "#catalog/DiscordUrls.ts";

import * as Messages from "./DiscordMessages.ts";
import { Discord, layer as discordLayer } from "./DiscordWebhook.ts";
import { FakeDiscord, layer as fakeDiscord, type Scripted, URL_PASTED } from "./FakeDiscord.ts";

const NOBODY: Messages.Pings = { users: [], roles: [] };

const ID = "1188000000000000001";
const TOKEN = "T".repeat(68);

describe("system/discord/Webhook parse", () => {
  it("accepts Discord's own hosts and API versions, rewritten to discord.com", () => {
    for (const host of [
      "discord.com",
      "ptb.discord.com",
      "canary.discord.com",
      "discordapp.com",
      "canary.discordapp.com",
    ]) {
      for (const api of ["/api", "/api/v10"]) {
        const hook = parse(` https://${host}${api}/webhooks/${ID}/${TOKEN} `);
        assert.deepStrictEqual(hook, { id: ID, token: TOKEN, threadId: null }, host + api);
      }
    }
    const threaded = parse(`${URL_PASTED}?thread_id=1188000000000000009`);
    assert.deepStrictEqual(threaded, { id: ID, token: TOKEN, threadId: "1188000000000000009" });
    if ("problem" in threaded) return;
    assert.strictEqual(
      canonical(threaded),
      `https://discord.com/api/webhooks/${ID}/${TOKEN}?thread_id=1188000000000000009`,
    );
  });

  it("refuses any other place, and never repeats what it was given", () => {
    const refused = [
      `http://discord.com/api/webhooks/${ID}/${TOKEN}`,
      `https://discord.com:8443/api/webhooks/${ID}/${TOKEN}`,
      `https://user:pass@discord.com/api/webhooks/${ID}/${TOKEN}`,
      `https://evil.discord.com.example/api/webhooks/${ID}/${TOKEN}`,
      `https://discord.com.evil.example/api/webhooks/${ID}/${TOKEN}`,
      `https://127.0.0.1/api/webhooks/${ID}/${TOKEN}`,
      `https://discord.gg/api/webhooks/${ID}/${TOKEN}`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}/github`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}/messages/1`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}?wait=true`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}?thread_id=abc`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}#x`,
      `https://discord.com/api/webhooks/not-a-snowflake/${TOKEN}`,
      `https://discord.com/api/webhooks/${ID}/short`,
      `https://discord.com/api/channels/${ID}/messages`,
      `${TOKEN}`,
    ];
    for (const url of refused) {
      const hook = parse(url);
      assert.isTrue("problem" in hook, url);
      if ("problem" in hook) assert.notInclude(hook.problem, TOKEN.slice(0, 8));
    }
  });
});

const live = Layer.provideMerge(
  Layer.unwrap(
    Effect.map(FakeDiscord, (fake) =>
      discordLayer({ origin: fake.origin, timeout: Duration.millis(300) }),
    ),
  ).pipe(Layer.provide(Client.layer)),
  fakeDiscord,
);

const hook = { id: ID, token: TOKEN, threadId: null };
const problem: Messages.Problem = {
  kind: "crash_loop_halted",
  severity: "critical",
  state: "open",
  summary: "survival keeps crashing: alloco stopped restarting it.",
  occurrences: 1,
  raisedAt: 0,
  calmAt: null,
  unit: "survival",
  project: "smp",
  link: "https://panel.example/servers/abc",
};

layer(live, { excludeTestServices: true })("system/discord/Webhook client", (it) => {
  it.effect("posts a Components v2 message, waits for its id and edits it by that id", () =>
    Effect.gen(function* () {
      const discord = yield* Discord;
      const fake = yield* FakeDiscord;
      const id = yield* discord.post(hook, Messages.problemMessage(problem, NOBODY, true));
      yield* discord.edit(
        hook,
        id,
        Messages.problemMessage({ ...problem, state: "resolved", calmAt: 1 }, NOBODY, false),
      );
      const seen = yield* fake.seen;
      assert.deepStrictEqual(
        seen.map((one) => [one.method, one.messageId, one.query, one.problems]),
        [
          ["POST", null, { wait: "true", with_components: "true" }, []],
          ["PATCH", id, { with_components: "true" }, []],
        ],
      );
      assert.notProperty(seen[1]?.body, "flags");
    }),
  );

  it.effect("says why Discord did not take a message, in words that never hold the token", () =>
    Effect.gen(function* () {
      const discord = yield* Discord;
      const fake = yield* FakeDiscord;
      const body = Messages.problemMessage(problem, NOBODY, true);
      const earlier = (yield* fake.seen).length;
      const reasonOf = (answer: Scripted) =>
        Effect.andThen(
          fake.script(answer),
          Effect.flip(discord.post({ ...hook, threadId: "1188000000000000009" }, body)),
        );
      const limited = yield* reasonOf({ status: 429, body: { retry_after: 1.5, global: false } });
      assert.deepInclude(limited, { reason: "limited", retryAfter: 1500 });
      const header = yield* reasonOf({ status: 429, headers: { "retry-after": "3" } });
      assert.strictEqual(header.retryAfter, 3000);
      const inHalfAMinute = DateTime.toDateUtc(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 30_000),
      ).toUTCString();
      const waits = [];
      for (const said of [inHalfAMinute, "soon", "999999", "0"]) {
        waits.push((yield* reasonOf({ status: 429, headers: { "retry-after": said } })).retryAfter);
      }
      // A date is a wait until then; a wait too long is cut, too short raised, unreadable a minute.
      assert.isTrue(waits[0] !== undefined && waits[0] > 25_000 && waits[0] <= 30_000);
      assert.deepStrictEqual(waits.slice(1), [60_000, 60 * 60 * 1000, 1000]);
      const negative = yield* reasonOf({ status: 429, body: { retry_after: -4, global: false } });
      assert.strictEqual(negative.retryAfter, 1000);
      assert.strictEqual((yield* reasonOf({ status: 502 })).reason, "down");
      for (const status of [401, 403]) {
        assert.strictEqual((yield* reasonOf({ status })).reason, "gone");
      }
      const gone = yield* reasonOf({
        status: 404,
        body: { code: 10015, message: "Unknown Webhook" },
      });
      assert.strictEqual(gone.reason, "gone");
      const refused = yield* reasonOf({
        status: 400,
        body: { code: 50035, message: "Invalid Form Body" },
      });
      assert.deepInclude(refused, { reason: "refused" });
      const hung = yield* reasonOf("hang");
      assert.strictEqual(hung.reason, "down");
      // Followed, the redirect would have been a second request: no answer but Discord's is taken.
      const before = (yield* fake.seen).length;
      const moved = yield* reasonOf({
        status: 307,
        headers: { location: `${fake.origin}/api/v10/webhooks/${ID}/${TOKEN}` },
      });
      // A redirect is no verdict on the message: it is tried again later.
      assert.strictEqual(moved.reason, "down");
      assert.strictEqual((yield* fake.seen).length, before + 1);
      for (const error of [limited, gone, refused, hung, moved]) {
        assert.notInclude(Formatter.format(error), TOKEN.slice(0, 8));
        assert.notInclude(error.message, TOKEN.slice(0, 8));
      }
      const mine = (yield* fake.seen).slice(earlier);
      assert.isTrue(mine.every((one) => one.query["thread_id"] === "1188000000000000009"));
    }),
  );

  it.effect("leaves the token out of every span", () =>
    Effect.gen(function* () {
      const discord = yield* Discord;
      const fake = yield* FakeDiscord;
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const body = Messages.problemMessage(problem, NOBODY, true);
      yield* Effect.gen(function* () {
        const id = yield* discord.post(hook, body);
        yield* discord.edit(hook, id, body);
        yield* fake.script({ status: 400 });
        yield* Effect.flip(discord.post(hook, body));
      }).pipe(Effect.withSpan("sends"), Effect.withTracer(tracer));
      assert.isNotEmpty(spans);
      for (const span of spans) {
        const held = Formatter.format([span.name, [...span.attributes], span.events, span.status]);
        assert.notInclude(held, TOKEN.slice(0, 8), span.name);
      }
    }),
  );

  it.effect("tells a deleted message from a deleted webhook", () =>
    Effect.gen(function* () {
      const discord = yield* Discord;
      const fake = yield* FakeDiscord;
      const id = yield* discord.post(hook, Messages.problemMessage(problem, NOBODY, true));
      // Another webhook, even in the same channel, finds no such message of its own.
      const other = { ...hook, id: "1188000000000000003" };
      const elsewhere = discord.edit(other, id, Messages.problemMessage(problem, NOBODY, false));
      assert.strictEqual((yield* Effect.flip(elsewhere)).reason, "deleted");
      yield* fake.deleteMessage(id);
      const edit = discord.edit(hook, id, Messages.problemMessage(problem, NOBODY, false));
      assert.strictEqual((yield* Effect.flip(edit)).reason, "deleted");
      yield* fake.deleteWebhook(ID);
      assert.strictEqual((yield* Effect.flip(edit)).reason, "gone");
    }),
  );
});
