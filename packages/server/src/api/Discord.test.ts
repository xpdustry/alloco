import { Access, Gateway, type Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Formatter from "effect/Formatter";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";

import { select } from "#access/TestAccess.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as TestStore from "#store/TestStore.ts";
import { DiscordDelivery } from "#system/discord/DiscordDelivery.ts";
import { FakeDiscord, pingedBy, type Seen, URL_PASTED } from "#system/discord/FakeDiscord.ts";

import {
  answers,
  as,
  bodyAs,
  elsewhere,
  forbidden,
  inviteBob,
  jsonText,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const TOKEN = URL_PASTED.split("/").at(-1) ?? "";
const HOUR = 60 * 60 * 1000;

const decodeIntegration = as(Gateway.Integration);

const connect = Effect.fn("connect")(function* (
  send: Send,
  cookie: string,
  org: Ids.OrgId,
  extra: object = {},
) {
  const made = yield* send.post(`/api/orgs/${org}/integrations`, cookie, {
    name: "alerts",
    kind: "discord",
    credential: URL_PASTED,
    ...extra,
  });
  assert.strictEqual(made.status, 201, Formatter.format(made.json));
  return yield* decodeIntegration(made.json);
});

const pass = Effect.flatMap(DiscordDelivery, (delivery) => delivery.pass);
const seen = Effect.flatMap(FakeDiscord, (fake) => fake.seen);
const calls = Effect.map(seen, (all) =>
  all.map((one): readonly [string, string | null] => [one.method, one.messageId]),
);
const textsIn = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (!Predicate.isObject(value)) return [];
  const content =
    "content" in value && typeof value["content"] === "string" ? [value["content"]] : [];
  return [...content, ...("components" in value ? textsIn(value["components"]) : [])];
};
/** The text a message shows, all of it. */
const textOf = (one: Seen | undefined) => textsIn(one?.body["components"]).join("\n");
const accentOf = (one: Seen | undefined) => {
  const top: unknown = one?.body["components"];
  const container: unknown = Array.isArray(top) ? top[0] : undefined;
  return Predicate.isObject(container) && "accent_color" in container
    ? container["accent_color"]
    : undefined;
};
const idOf = (rows: ReadonlyArray<ReadonlyArray<unknown>>) => String(rows[0]?.[1]);

const unitAlert = (
  unit: Ids.UnitId,
  kind: "crash_loop_halted" | "backup_failed" = "crash_loop_halted",
  at = 0,
) => TestOps.alerted(`unit:${unit}`, `unit:${unit}`, at, kind);

const messages = select`
  SELECT alert_id, message_id, sent_state, sent_occurrences FROM discord_message ORDER BY alert_id
`;

/** Saves `changes` on the integration, at its current revision. */
const change = Effect.fn("change")(function* (
  send: Send,
  cookie: string,
  org: Ids.OrgId,
  id: Ids.IntegrationId,
  changes: object,
) {
  const path = `/api/orgs/${org}/integrations/${id}`;
  const listed = yield* send.get(`/api/orgs/${org}/integrations`, cookie);
  const current = (yield* bodyAs(Gateway.IntegrationList)(Effect.succeed(listed))).integrations;
  const revision = current.find((one) => one.id === id)?.revision;
  const answer = yield* send.patch(path, cookie, { revision, ...changes });
  assert.strictEqual(answer.status, 200, Formatter.format(answer.json));
  return yield* decodeIntegration(answer.json);
});
const otherUrl = (id: string) => URL_PASTED.replace("1188000000000000001", id);

const delivery = (send: Send, cookie: string, org: Ids.OrgId) =>
  send.get(`/api/orgs/${org}/integrations`, cookie).pipe(
    bodyAs(Gateway.IntegrationList),
    Effect.map((list) => list.integrations[0]?.discord),
  );

layer(TestStore.platform, { buildPerTest: true })("system/discord/Delivery", (it) => {
  describe("problems", () => {
    it.effect(
      "posts one message per problem, and edits that message as it is raised again, seen and resolved",
      withSeed(function* ({ send, cookie, first }, { org }) {
        yield* connect(send, cookie, org);
        const alert = yield* unitAlert(first.id);
        yield* pass;
        const [posted] = yield* seen;
        assert.deepStrictEqual(posted?.problems, []);
        assert.strictEqual(posted?.method, "POST");
        // A warning posts quietly: no notification, nobody mentioned.
        assert.strictEqual(posted?.body["flags"], (1 << 15) | (1 << 12));
        assert.deepStrictEqual(posted?.body["allowed_mentions"], { parse: [] });
        assert.include(textOf(posted), "first");
        const id = idOf(yield* messages);

        yield* unitAlert(first.id);
        yield* pass;
        yield* answers(send.post(`/api/alerts/${alert}/acknowledge`, cookie), 200);
        yield* pass;
        yield* answers(send.post(`/api/alerts/${alert}/resolve`, cookie), 200);
        yield* pass;
        yield* pass;
        assert.deepStrictEqual(yield* calls, [
          ["POST", null],
          ["PATCH", id],
          ["PATCH", id],
          ["PATCH", id],
        ]);
        const all = yield* seen;
        assert.include(textOf(all[1]), "2 times");
        assert.include(textOf(all[2]), "Acknowledged");
        assert.include(textOf(all[3]), "Resolved");
        assert.strictEqual(accentOf(all[3]), 0x23a55a);
        assert.isTrue(all.every((one) => one.problems.length === 0));
        assert.deepStrictEqual(yield* messages, [[alert, id, "resolved", 2]]);
        assert.deepInclude(yield* delivery(send, cookie, org), { stopped: false });
      }),
    );

    it.effect(
      "pings the chosen users and roles once per new problem, by what is chosen then",
      withSeed(function* ({ send, cookie, first, second }, { org }) {
        const user = "118800000000000010";
        const role = "1188000000000000020";
        const pinged = Effect.map(seen, (all) =>
          all.map((one): readonly [string, ReadonlyArray<string>] => [
            one.method,
            pingedBy(one.body),
          ]),
        );
        const integration = yield* connect(send, cookie, org, {
          discord: { startsAndStops: true, deploys: true, pingUsers: [user, user] },
        });
        assert.deepInclude(integration.discord, { pingUsers: [user], pingRoles: [] });
        const alert = yield* unitAlert(first.id);
        yield* pass;
        yield* unitAlert(first.id);
        yield* pass;
        yield* answers(send.post(`/api/alerts/${alert}/resolve`, cookie), 200);
        yield* pass;
        const path = `/api/orgs/${org}/integrations/${integration.id}`;
        yield* answers(send.post(`${path}/test`, cookie), 200);
        assert.deepStrictEqual(yield* pinged, [
          ["POST", [`<@${user}>`]],
          // Raised again: still highlighted. Discord notifies of no edit.
          ["PATCH", [`<@${user}>`]],
          ["PATCH", []],
          ["POST", []],
        ]);

        // Only the roles are said: the users stay. Then an empty list ends their pings.
        const both = yield* change(send, cookie, org, integration.id, {
          discord: { pingRoles: [role] },
        });
        assert.deepInclude(both.discord, {
          startsAndStops: true,
          deploys: true,
          pingUsers: [user],
          pingRoles: [role],
        });
        yield* unitAlert(second.id);
        yield* pass;
        assert.deepStrictEqual((yield* pinged).at(-1), ["POST", [`<@&${role}>`, `<@${user}>`]]);
        yield* change(send, cookie, org, integration.id, {
          discord: { pingUsers: [], pingRoles: [] },
        });
        yield* unitAlert(second.id, "backup_failed");
        yield* pass;
        assert.deepStrictEqual((yield* pinged).at(-1), ["POST", []]);
        assert.isTrue((yield* seen).every((one) => one.problems.length === 0));
      }),
    );

    it.effect(
      "refuses to ping anything that is not a Discord ID, or too many of them",
      withSeed(function* ({ send, cookie }, { org }) {
        const base = `/api/orgs/${org}/integrations`;
        const id = (index: number) => `11880000000000000${index + 10}`;
        for (const pingRoles of [
          ["everyone"],
          ["@here"],
          ["<@&1188000000000000020>"],
          ["1188000000000000020> @everyone"],
          ["1188000000000000020\n"],
          [""],
          ["1234"],
          // Past what 63 bits hold, which Discord refuses with the whole message.
          ["9223372036854775808"],
          ["99999999999999999999"],
          Array.from({ length: 11 }, (_, index) => id(index)),
        ]) {
          const answer = yield* send.post(base, cookie, {
            name: "alerts",
            kind: "discord",
            credential: URL_PASTED,
            discord: { pingRoles },
          });
          assert.isTrue(answer.status === 400 || answer.status === 422, pingRoles.join());
        }
        yield* connect(send, cookie, org, {
          discord: { pingRoles: Array.from({ length: 10 }, (_, index) => id(index)) },
        });
      }),
    );

    it.effect(
      "sends the organisation's problems only: not the node's, nor another organisation's",
      withSeed(function* ({ send, cookie, project }, { org }) {
        yield* connect(send, cookie, org);
        const other = yield* elsewhere(send, cookie);
        yield* TestOps.alerted("node", "domain:panel.example", 0, "certificate_failed");
        yield* unitAlert(other.unit.id);
        yield* TestOps.alerted(`project:${other.project.id}`, "volume:x", 0, "backup_failed");
        yield* pass;
        assert.deepStrictEqual(yield* seen, []);
        yield* TestOps.alerted(`project:${project.id}`, "volume:y", 0, "backup_failed");
        yield* TestOps.alerted(`org:${org}`, "org:thing", 0, "backup_failed");
        yield* pass;
        assert.deepStrictEqual(yield* calls, [
          ["POST", null],
          ["POST", null],
        ]);
        assert.notInclude((yield* seen).map(textOf).join("\n"), "elsewhere");
      }),
    );

    it.effect(
      "a new webhook sends the problems open now once, and none that ended or were seen before it",
      withSeed(function* ({ send, cookie, first, second }, { org }) {
        const ended = yield* unitAlert(first.id, "backup_failed");
        yield* answers(send.post(`/api/alerts/${ended}/resolve`, cookie), 200);
        const seenAlready = yield* unitAlert(second.id, "backup_failed");
        yield* answers(send.post(`/api/alerts/${seenAlready}/acknowledge`, cookie), 200);
        const open = yield* unitAlert(first.id);
        yield* connect(send, cookie, org);
        yield* pass;
        yield* pass;
        assert.deepStrictEqual(yield* calls, [["POST", null]]);
        assert.deepStrictEqual(
          (yield* messages).map((row) => row[0]),
          [open],
        );
      }),
    );

    it.effect(
      "sums up more than five new problems in one message, which follows each of them",
      withSeed(function* ({ send, cookie, first, project }, { org }) {
        const user = "118800000000000010";
        yield* connect(send, cookie, org, { discord: { pingUsers: [user] } });
        for (let volume = 0; volume < 50; volume++) {
          yield* TestOps.alerted(`project:${project.id}`, `volume:v${volume}`, 0, "backup_failed");
        }
        const crash = yield* unitAlert(first.id);
        yield* pass;
        yield* pass;
        const [summary, ...others] = yield* seen;
        assert.isEmpty(others);
        assert.deepStrictEqual(summary?.problems, []);
        assert.deepStrictEqual(pingedBy(summary?.body ?? {}), [`<@${user}>`]);
        assert.include(textOf(summary), "51 problems at once, 51 open");
        assert.include(textOf(summary), "…and 41 more.");

        yield* answers(send.post(`/api/alerts/${crash}/resolve`, cookie), 200);
        yield* pass;
        const [, edited, ...more] = yield* seen;
        assert.isEmpty(more);
        assert.strictEqual(edited?.method, "PATCH");
        assert.include(textOf(edited), "51 problems at once, 50 open");
      }),
    );
  });

  describe("Discord's answers", () => {
    it.effect(
      "sends the problems of a refused summary one by one, over passes, and none refused alone again",
      withSeed(function* ({ send, cookie, project }, { org }) {
        yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        for (let volume = 0; volume < 12; volume++) {
          yield* TestOps.alerted(`project:${project.id}`, `volume:v${volume}`, 0, "backup_failed");
        }
        const refusal = { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
        yield* fake.script(refusal, refusal);
        yield* pass;
        assert.lengthOf(yield* seen, 10);
        yield* pass;
        yield* pass;
        assert.lengthOf(yield* seen, 13);
        const unsent = (yield* messages).filter(([, messageId]) => messageId === null);
        assert.lengthOf(unsent, 1);
      }),
    );

    it.effect(
      "stops a webhook Discord refuses, says so on the integration and raises no alert of its own",
      withSeed(function* ({ send, cookie, first }, { org }) {
        const integration = yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        yield* fake.deleteWebhook("1188000000000000001");
        yield* unitAlert(first.id);
        yield* pass;
        yield* pass;
        assert.strictEqual((yield* seen).length, 1);
        const stopped = yield* delivery(send, cookie, org);
        assert.isTrue(stopped?.stopped);
        assert.isFalse(stopped?.lastDelivery?.ok);
        assert.include(stopped?.lastDelivery?.detail, "404");
        assert.deepStrictEqual(yield* select`SELECT count(*) FROM alert`, [[1]]);

        // A new URL is tried again.
        const renewed = URL_PASTED.replace("1188000000000000001", "1188000000000000003");
        const updated = yield* send.patch(
          `/api/orgs/${org}/integrations/${integration.id}`,
          cookie,
          {
            revision: integration.revision,
            credential: renewed,
          },
        );
        assert.strictEqual(updated.status, 200);
        assert.strictEqual((yield* decodeIntegration(updated.json)).address, "1188000000000000003");
        yield* pass;
        assert.deepStrictEqual((yield* calls).at(-1), ["POST", null]);
        assert.isFalse((yield* delivery(send, cookie, org))?.stopped);
      }),
    );

    it.effect(
      "waits as long as Discord asks, backs off while it fails, and says why",
      withSeed(function* ({ send, cookie, first }, { org }) {
        yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        yield* fake.script({ status: 429, body: { retry_after: 5, global: false } });
        yield* unitAlert(first.id);
        yield* pass;
        yield* pass;
        assert.strictEqual((yield* seen).length, 1);
        yield* TestClock.adjust("5 seconds");
        yield* pass;
        assert.strictEqual((yield* seen).length, 2);
        assert.deepInclude((yield* delivery(send, cookie, org))?.lastDelivery, { ok: true });

        yield* fake.script({ status: 503 }, { status: 502 });
        yield* unitAlert(first.id, "backup_failed");
        yield* pass;
        yield* TestClock.adjust("29 seconds");
        yield* pass;
        assert.strictEqual((yield* seen).length, 3);
        const failing = yield* delivery(send, cookie, org);
        assert.deepInclude(failing?.lastDelivery, {
          ok: false,
          detail: "Discord answered 503. alloco tries again.",
        });
        yield* TestClock.adjust("1 second");
        yield* pass;
        // The second failure waits twice as long.
        yield* TestClock.adjust("59 seconds");
        yield* pass;
        assert.strictEqual((yield* seen).length, 4);
        yield* TestClock.adjust("1 second");
        yield* pass;
        assert.strictEqual((yield* seen).length, 5);
        assert.deepInclude((yield* delivery(send, cookie, org))?.lastDelivery, {
          ok: true,
          detail: null,
        });
      }),
    );

    it.effect(
      "gives up on a change older than a day",
      withSeed(function* ({ send, cookie, first }, { org }) {
        yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        yield* fake.script({ status: 500 }, { status: 500 }, { status: 500 });
        const alert = yield* unitAlert(first.id);
        yield* pass;
        yield* TestClock.adjust(25 * HOUR);
        yield* pass;
        yield* pass;
        assert.strictEqual((yield* seen).length, 1);
        assert.deepStrictEqual(yield* messages, [[alert, null, "open", 1]]);
      }),
    );

    it.effect(
      "keeps an open problem in its summary when its last change is overdue",
      withSeed(function* ({ send, cookie, project }, { org }) {
        yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        const raise = (volume: number) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            TestOps.alerted(`project:${project.id}`, `volume:v${volume}`, now, "backup_failed"),
          );
        for (let volume = 0; volume < 6; volume++) yield* raise(volume);
        yield* pass;
        yield* fake.script({ status: 500 });
        yield* raise(0);
        yield* pass;
        yield* TestClock.adjust(25 * HOUR);
        yield* raise(1);
        yield* pass;
        const sent = yield* seen;
        assert.deepStrictEqual(
          sent.map(({ method }) => method),
          ["POST", "PATCH", "PATCH"],
        );
        assert.include(textOf(sent.at(-1)), "6 problems at once, 6 open");
      }),
    );

    it.effect(
      "a node stopped between Discord taking a message and saving its id sends it again: a duplicate, never a lost problem",
      withSeed(function* ({ send, cookie, first }, { org }) {
        yield* connect(send, cookie, org);
        const fake = yield* FakeDiscord;
        yield* fake.script("hang");
        yield* unitAlert(first.id);
        const running = yield* Effect.forkChild(pass);
        yield* seen.pipe(
          Effect.repeat({
            until: (all) => all.length === 1,
            schedule: Schedule.spaced("10 millis"),
          }),
          TestClock.withLive,
        );
        yield* Fiber.interrupt(running);
        assert.deepStrictEqual(yield* messages, []);
        yield* pass;
        assert.deepStrictEqual(yield* calls, [
          ["POST", null],
          ["POST", null],
        ]);
        assert.lengthOf(yield* messages, 1);
      }),
    );
  });

  describe("starts, stops and deploys", () => {
    it.effect(
      "are sent only once asked for, from then on",
      withSeed(function* ({ send, cookie, first }, { org }) {
        const integration = yield* connect(send, cookie, org);
        const filed = (verb: "unit.start" | "unit.stop" | "unit.deploy", at: number) =>
          TestStore.write(
            appendHistory({ unitId: first.id, actor: "system", verb, detail: {}, at }),
          );
        yield* filed("unit.start", 1);
        yield* pass;
        assert.deepStrictEqual(yield* seen, []);
        const asked = yield* send.patch(`/api/orgs/${org}/integrations/${integration.id}`, cookie, {
          revision: integration.revision,
          discord: { startsAndStops: true },
        });
        assert.deepInclude((yield* decodeIntegration(asked.json)).discord, {
          startsAndStops: true,
          deploys: false,
        });
        yield* pass;
        assert.deepStrictEqual(yield* seen, []);
        yield* filed("unit.stop", 2);
        yield* filed("unit.deploy", 3);
        yield* filed("unit.start", 4);
        yield* pass;
        yield* pass;
        const [activity] = yield* seen;
        assert.strictEqual((yield* seen).length, 1);
        assert.deepStrictEqual(activity?.problems, []);
        // History holds what was asked: the words say so, not that it happened.
        assert.include(textOf(activity), "stopping");
        assert.include(textOf(activity), "starting");
        assert.notInclude(textOf(activity), "deployed");
      }),
    );
  });

  describe("the webhook URL", () => {
    it.effect(
      "only someone who manages the organisation and may read all its configuration connects Discord to it",
      withSeed(function* ({ send, cookie }, { org }) {
        const integration = yield* connect(send, cookie, org);
        const role = yield* send
          .post(`/api/orgs/${org}/roles`, cookie, {
            name: "Manager",
            permissions: ["org.manage"],
          })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.orgScope(org), role.id);
        const bob = yield* signIn(send, "bob");
        const base = `/api/orgs/${org}/integrations`;
        yield* forbidden(
          send.post(base, bob, { name: "mine", kind: "discord", credential: URL_PASTED }),
        );
        const { revision } = integration;
        yield* forbidden(
          send.patch(`${base}/${integration.id}`, bob, {
            revision,
            credential: otherUrl("1188000000000000003"),
          }),
        );
        yield* forbidden(
          send.patch(`${base}/${integration.id}`, bob, { revision, discord: { deploys: true } }),
        );
        // What tells nobody more than they may see stays theirs: a name, a test.
        const renamed = yield* send.patch(`${base}/${integration.id}`, bob, {
          revision,
          name: "renamed",
        });
        assert.strictEqual(renamed.status, 200, Formatter.format(renamed.json));
        const tested = yield* send.post(`${base}/${integration.id}/test`, bob);
        assert.strictEqual(tested.status, 200);
      }),
    );

    it.effect(
      "is sealed and never shown, and a wrong one is refused without being repeated",
      withSeed(function* ({ send, cookie }, { org }) {
        const base = `/api/orgs/${org}/integrations`;
        const made = yield* send.post(base, cookie, {
          name: "alerts",
          kind: "discord",
          credential: URL_PASTED.replace("discord.com/api", "canary.discord.com/api/v10"),
        });
        assert.strictEqual(made.status, 201);
        const integration = yield* decodeIntegration(made.json);
        assert.deepInclude(integration, { address: "1188000000000000001", hasCredential: true });
        const listed = yield* send.get(base, cookie);
        const tested = yield* send.post(`${base}/${integration.id}/test`, cookie);
        assert.deepInclude((yield* decodeIntegration(tested.json)).discord?.lastDelivery, {
          ok: true,
        });
        for (const answer of [made.json, listed.json, tested.json]) {
          assert.notInclude(yield* jsonText(answer), TOKEN.slice(0, 12));
        }
        const plain = `%${TOKEN.slice(0, 12)}%`;
        assert.deepStrictEqual(
          yield* select`
            SELECT (SELECT count(*) FROM secret_version WHERE CAST(envelope AS TEXT) LIKE ${plain})
              + (SELECT count(*) FROM integration WHERE address || name LIKE ${plain})
          `,
          [[0]],
        );

        for (const refused of [
          {
            name: "a",
            kind: "discord",
            credential: `https://evil.example/api/webhooks/1188000000000000001/${TOKEN}`,
          },
          { name: "b", kind: "discord", credential: URL_PASTED, address: URL_PASTED },
          {
            name: "c",
            kind: "s3",
            credential: URL_PASTED,
            discord: { deploys: true },
            address: "https://s3.example",
            accessKeyId: "k",
          },
        ]) {
          const answer = yield* send.post(base, cookie, refused);
          assert.strictEqual(answer.status, 422, Formatter.format(answer.json));
          assert.notInclude(yield* jsonText(answer.json), TOKEN.slice(0, 12));
        }
      }),
    );
  });
});
