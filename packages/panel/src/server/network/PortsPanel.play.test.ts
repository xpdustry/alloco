import { Catalog, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { refusal, TestNode } from "../../api/TestNode.ts";
import { PanelTest, pass } from "../../api/TestPanel.ts";
import {
  button,
  configuredUnit,
  dialog,
  discard,
  menuitem,
  replyWith,
  serveNetwork,
  stageOf,
  testDirectDomain,
  testPort,
  textbox,
  timesAsked,
  toast,
  unitPath,
  words,
} from "../settings/TestUnitSections.ts";
import { UnitPortsPanel } from "./PortsPanel.ts";

const Stage = stageOf((h, unitId) => [UnitPortsPanel(h, { props: { unitId } })]);

const stopped = configuredUnit({ wantedState: "stopped", observedState: "stopped" });
const container = textbox("Container port");

const opened = Effect.fn("opened")(function* (unit: Catalog.Unit) {
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(200);
  return play;
});

layer(PanelTest, { buildPerTest: true })("UnitPortsPanel", (it) => {
  it.effect("keeps a new port through a 503", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveNetwork(stopped, { ports: [], domains: [] });
      const play = yield* opened(stopped);
      yield* play.click(button("Add port"));
      yield* pass(100);
      yield* play.type(container, "99999");
      yield* play.expect(words("Container port must be between 1 and 65535.")).toHaveCount(1);
      yield* play.type(container, "8080");

      yield* node.answer(
        `POST ${unitPath("/ports")}`,
        Effect.succeed(refusal(503, "Node restarting")),
      );
      const submit = button("Add port").pipe(Locator.inside(dialog));
      yield* play.click(submit);
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("alert")).toHaveCount(1);
      yield* play.expect(container).toHaveValue("8080");

      yield* node.answer(
        `POST ${unitPath("/ports")}`,
        replyWith(Catalog.UnitPort, testPort({ containerPort: 8080 }), 201),
      );
      yield* play.click(submit);
      yield* pass(100);
      yield* play.expect(container).toBeAbsent();
      yield* play.expect(toast("Port added")).toHaveCount(1);
    }),
  );

  it.effect("publishes a port only inside the organisation's free ranges", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const port = testPort({ containerPort: 25_565 });
      const other = testPort({
        id: Ids.PortId.make("prt_4rjwbb"),
        containerPort: 25_566,
        hostPort: 30_000,
      });
      yield* serveNetwork(stopped, { ports: [port, other], domains: [] });
      const play = yield* opened(stopped);
      yield* play.click(button("Actions for 25565/tcp"));
      yield* play.click(menuitem("Publish port…"));
      yield* pass(200);
      const host = textbox("Public port");
      yield* play.type(host, "30000");
      yield* play.expect(words("Port 30000 is already published.")).toHaveCount(1);
      yield* play.type(host, "40000");
      yield* play.expect(words("Outside Acme's allowed port ranges.")).toHaveCount(1);
      yield* play.expect(button("Publish")).toBeDisabled();
      yield* play.click(button("Use 30001"));
      yield* play.expect(host).toHaveValue("30001");
      yield* node.answer(
        `PATCH ${unitPath(`/ports/${port.id}`)}`,
        replyWith(Catalog.UnitPort, { ...port, hostPort: 30_001 }),
      );
      yield* play.click(button("Publish"));
      yield* pass(100);
      yield* play.expect(toast("Port published on 30001")).toHaveCount(1);
    }),
  );

  it.effect("locks a public port while the server runs", () =>
    Effect.gen(function* () {
      const running = configuredUnit();
      yield* serveNetwork(running, { ports: [testPort({ hostPort: 30_000 })], domains: [] });
      const play = yield* opened(running);
      yield* play.click(button("Actions for 80/tcp"));
      yield* play.expect(menuitem(/^Remove port…/u)).toHaveAttribute("aria-disabled", "true");
    }),
  );

  it.effect("names the domains that go away with a port", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const port = testPort({ http: true });
      const domain = testDirectDomain({ portId: port.id });
      yield* serveNetwork(stopped, { ports: [port], domains: [domain] });
      const play = yield* opened(stopped);
      yield* play.click(button("Actions for 80/tcp"));
      yield* play.click(menuitem("Remove port…"));
      yield* pass(100);
      yield* play
        .expect(discard)
        .toHaveText(/Alloco will release these domains.*play\.example\.org/u);
      yield* node.answer(
        `DELETE ${unitPath(`/ports/${port.id}`)}`,
        Effect.succeed({ status: 204, body: "" }),
      );
      yield* play.click(button("Remove port"));
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, `DELETE ${unitPath(`/ports/${port.id}`)}`);
      yield* play.expect(discard).toBeAbsent();
    }),
  );

  it.effect("removes no port before it knows which domains go away", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      const port = testPort({ http: true });
      const removal = `DELETE ${unitPath(`/ports/${port.id}`)}`;
      const network = { ports: [port], domains: [testDirectDomain({ portId: port.id })] };
      yield* serveNetwork(stopped, network);
      yield* node.answer(removal, Effect.succeed({ status: 204, body: "" }));
      const play = yield* opened(stopped);
      const ask = play
        .click(button("Actions for 80/tcp"))
        .pipe(Effect.andThen(play.click(menuitem("Remove port…"))), Effect.andThen(pass(100)));
      yield* ask;
      yield* play.expect(discard).toHaveText(/play\.example\.org/u);
      yield* play.click(button("Cancel"));
      yield* pass(100);
      yield* play.expect(discard).toBeAbsent();

      // A previous list of domains cannot stand in for a failed check.
      yield* node.answer(
        `GET ${unitPath("/domains")}`,
        Effect.succeed(refusal(403, "Access denied")),
      );
      yield* ask;
      yield* play
        .expect(HtmlLocator.role("alert").pipe(Locator.inside(discard)))
        .toHaveText(/port and its domains/u);
      yield* play.expect(button("Remove port")).toBeDisabled();
      const early = yield* timesAsked(removal);
      assert.strictEqual(early, 0);

      yield* serveNetwork(stopped, network);
      yield* play.click(button("Try again").pipe(Locator.inside(discard)));
      yield* pass(100);
      yield* play.expect(discard).toHaveText(/play\.example\.org/u);
      yield* play.click(button("Remove port"));
      yield* pass(100);
      yield* play.expect(discard).toBeAbsent();
      const times = yield* timesAsked(removal);
      assert.strictEqual(times, 1);
    }),
  );
});
