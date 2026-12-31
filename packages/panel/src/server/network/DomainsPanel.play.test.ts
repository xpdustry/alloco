import { Gateway, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { refusal, TestNode } from "../../api/TestNode.ts";
import { PanelTest, pass } from "../../api/TestPanel.ts";
import {
  button,
  configuredUnit,
  discard,
  menuitem,
  replyJson,
  replyWith,
  serveNetwork,
  stageOf,
  staleRevision,
  testHttpDomain,
  testPort,
  textbox,
  timesAsked,
  toast,
  unitPath,
  words,
} from "../settings/TestUnitSections.ts";
import { UnitDomainsPanel } from "./DomainsPanel.ts";

const Stage = stageOf((h, unitId) => [UnitDomainsPanel(h, { props: { unitId } })]);

const unit = configuredUnit();
const port = testPort({ http: true });
const hostname = textbox("Hostname");

const opened = Effect.fn("opened")(function* (domains: ReadonlyArray<Gateway.Domain>) {
  yield* serveNetwork(unit, { ports: [port], domains });
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(200);
  return play;
});

const checked = testHttpDomain({
  originLock: true,
  lastCheck: {
    checkedAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
    summary: "The AAAA record points to another server.",
    checks: [
      {
        check: "address",
        status: "points_elsewhere",
        name: "map.example.org",
        expected: ["203.0.113.7"],
        found: [{ type: "AAAA", value: "2001:db8::1", matches: false }],
        resolver: { kind: "recursive", server: "1.1.1.1", name: null, zone: null, reason: null },
        error: null,
        omitted: 0,
      },
    ],
    warnings: [{ code: "origin_lock_unproxied", source: "dns", detail: "Origin lock is on." }],
  },
});

layer(PanelTest, { buildPerTest: true })("UnitDomainsPanel", (it) => {
  it.effect("keeps a typed claim through a 503", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened([]);
      yield* play.click(button("Claim domain"));
      yield* pass(100);
      yield* play.type(hostname, "map");
      yield* play.expect(words("Use a full hostname, such as map.example.org.")).toHaveCount(1);
      const label = "a".repeat(63);
      const longest = `*.${label}.${label}.${label}.${"b".repeat(44)}`;
      yield* play.type(hostname, longest + "b".repeat(16));
      yield* play.expect(words("Use a hostname of 253 characters or fewer.")).toHaveCount(1);
      yield* play.type(hostname, `${longest}b`);
      yield* play
        .expect(words("Shorten the hostname to leave room for DNS verification."))
        .toHaveCount(1);
      yield* play.type(hostname, longest);
      yield* play
        .expect(words("A wildcard domain needs a Cloudflare integration to issue its certificate."))
        .toHaveCount(1);
      yield* play.type(hostname, "map.example.org");

      yield* node.answer(
        `POST ${unitPath("/domains")}`,
        Effect.succeed(refusal(503, "Node restarting")),
      );
      yield* play.click(button("Claim"));
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* play.expect(hostname).toHaveValue("map.example.org");

      yield* node.answer(
        `POST ${unitPath("/domains")}`,
        replyWith(Gateway.Domain, testHttpDomain(), 201),
      );
      yield* play.click(button("Claim"));
      yield* pass(100);
      yield* play.expect(hostname).toBeAbsent();
      yield* play.expect(toast("map.example.org claimed")).toHaveCount(1);
    }),
  );

  it.effect("shows the records to add, what the last check found, and checks again", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened([checked]);
      yield* play
        .expect(words("Waiting for DNS").pipe(Locator.inside(HtmlLocator.role("cell"))))
        .toHaveCount(2);
      yield* play.click(button("Details for map.example.org"));
      yield* pass(100);
      yield* play.expect(words("alloco-verify=abc")).toHaveCount(1);
      yield* play
        .expect(Locator.text(/^Stale AAAA record 2001:db8::1 points elsewhere/u))
        .toHaveCount(1);
      yield* play.expect(Locator.text(/^Origin lock answers visitors with 403/u)).toHaveCount(1);
      yield* play.expect(words("Stale")).toHaveCount(1);
      yield* node.answer(
        `POST ${unitPath(`/domains/${checked.id}/retry`)}`,
        replyWith(Gateway.Domain, checked),
      );
      yield* play.click(button("Check again"));
      yield* pass(100);
      yield* play.expect(toast("map.example.org checked")).toHaveCount(1);
    }),
  );

  it.effect("keeps the release question open with the reason it failed", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const play = yield* opened([checked]);
      const path = `DELETE ${unitPath(`/domains/${checked.id}`)}`;
      yield* node.answer(path, Effect.succeed(refusal(503, "Node restarting")));
      yield* play.click(button("Actions for map.example.org"));
      yield* play.click(menuitem("Release domain…"));
      yield* pass(100);
      yield* play.expect(discard).toHaveAccessibleName("Release map.example.org?");
      yield* play.click(button("Release domain"));
      yield* pass(100);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* node.answer(path, Effect.succeed({ status: 204, body: "" }));
      yield* play.click(button("Release domain"));
      yield* pass(100);
      yield* play.expect(discard).toBeAbsent();
      const asked = yield* node.asked;
      assert.lengthOf(
        asked.filter((each) => each === path),
        2,
      );
    }),
  );

  it.effect("reports a refused primary domain change and lets the person retry", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const original = testHttpDomain({ hostname: "original.example.org" });
      const chosen = testHttpDomain({
        id: Ids.DomainClaimId.make("dom_4rjwbb"),
        hostname: "chosen.example.org",
        primary: false,
      });
      const play = yield* opened([original, chosen]);
      const change = `PATCH ${unitPath(`/domains/${chosen.id}`)}`;
      const row = HtmlLocator.role("row", { name: /chosen\.example\.org/u });
      const primary = words("Primary").pipe(Locator.inside(row));
      const choose = play
        .click(button("Actions for chosen.example.org"))
        .pipe(Effect.andThen(play.click(menuitem("Make primary"))), Effect.andThen(pass(100)));
      yield* node.answer(change, replyJson(staleRevision, 409));
      yield* choose;
      yield* play.expect(toast(/This resource changed since you loaded it\./u)).toHaveCount(1);
      yield* play.expect(primary).toBeAbsent();

      const now = { ...chosen, primary: true };
      yield* node.answer(change, replyWith(Gateway.Domain, now));
      yield* serveNetwork(unit, { ports: [port], domains: [{ ...original, primary: false }, now] });
      yield* choose;
      yield* play.expect(toast("Primary domain changed")).toHaveCount(1);
      yield* play.expect(primary).toHaveCount(1);
      const times = yield* timesAsked(change);
      assert.strictEqual(times, 2);
    }),
  );
});
