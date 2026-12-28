import { Console } from "@alloco/contract";
import { assert, layer, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { stageOf } from "../account/shared/TestStage.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { outlastRetries, PanelTest, pass } from "../api/TestPanel.ts";
import { jsonText } from "../browser/jsonText.ts";
import {
  button,
  configuredUnit,
  replyWith,
  serveUnit,
  unitPath,
} from "../unit-sections/TestUnitSections.ts";
import { ConsolePanel } from "./ConsolePanel.ts";

const OUTPUT = `GET ${unitPath("/console/output")}`;
const AT_TEXT = "2026-12-01T12:00:00.000Z";
const AT = DateTime.makeUnsafe(AT_TEXT);
const unit = configuredUnit();

const Stage = stageOf((h) => [ConsolePanel(h, { key: "console", props: { unit, search: "" } })]);

const lineOf = (seq: number): Console.ConsoleLine => ({
  seq,
  at: AT,
  stream: "stdout",
  text: `line ${seq}`,
});

const span = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => lineOf(from + index));

const output = (lines: ReadonlyArray<Console.ConsoleLine>, truncated = false) =>
  replyWith(Console.ConsoleOutput, {
    lines,
    oldestSeq: lines[0]?.seq ?? null,
    latestSeq: 100_000,
    truncated,
  });

type Frame = typeof Console.ConsoleServerFrame.Encoded;

class FakeSocket extends EventTarget {
  static opened: Array<FakeSocket> = [];
  readyState = 0;
  readonly url: string;

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.opened.push(this);
  }

  say(...frames: ReadonlyArray<Frame>) {
    if (this.readyState === 0) {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    for (const frame of frames)
      this.dispatchEvent(new MessageEvent("message", { data: jsonText(frame) }));
  }

  print(from: number, to: number) {
    this.say(...span(from, to).map((line) => ({ type: "line" as const, ...line, at: AT_TEXT })));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }

  send() {}
}

const sockets = Effect.acquireRelease(
  Effect.sync(() => {
    FakeSocket.opened = [];
    vi.stubGlobal("location", { href: "http://node.test/", origin: "http://node.test" });
    vi.stubGlobal("WebSocket", FakeSocket);
  }),
  () => Effect.sync(() => vi.unstubAllGlobals()),
);

const latest = Effect.sync(() => {
  const socket = FakeSocket.opened.at(-1);
  if (socket === undefined) throw new Error("The console did not open a socket");
  return socket;
});

const afterOf = ({ url }: FakeSocket) => new URL(url).searchParams.get("after");

const opened = Effect.gen(function* () {
  yield* sockets;
  yield* serveUnit(unit);
  const play = yield* HtmlPlay.make(Stage, {});
  yield* pass(20);
  return { play, node: yield* TestNode, socket: yield* latest };
});

const log = HtmlLocator.role("log");
const note = HtmlLocator.role("note");
const shown = (text: string | RegExp) => Locator.inside(log, Locator.text(text));
const status = (text: string | RegExp) =>
  Locator.and(HtmlLocator.role("status"), Locator.text(text));
const loadOlder = button("Load older lines");

layer(PanelTest, { buildPerTest: true })("ConsolePanel", (it) => {
  it.effect("loads older pages until the start of what the node keeps", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      const asked = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* node.answer(OUTPUT, (search) =>
        Ref.update(asked, (before) => [...before, search.toString()]).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const before = Number(search.get("before"));
              return output(span(Math.max(1501, before - 1000), before - 1));
            }),
          ),
          Effect.delay("200 millis"),
        ),
      );
      socket.print(3001, 3010);
      socket.say({ type: "ready", latestSeq: 3010 });
      yield* pass(20);

      yield* play.click(loadOlder);
      yield* pass(20);
      yield* play.expect(shown("Loading older lines…")).toExist();
      yield* pass(60);
      yield* play.click(loadOlder);
      yield* pass(60);
      yield* play.expect(log).toHaveText(/Start of saved output/u);
      yield* play.expect(loadOlder).toBeAbsent();
      const searches = yield* Ref.get(asked);
      assert.deepStrictEqual(searches, ["before=3001&limit=1000", "before=2001&limit=1000"]);
    }),
  );

  it.effect("offers a retry when older lines cannot be read", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      yield* node.answer(OUTPUT, Effect.succeed(refusal(503, "The node is starting")));
      socket.print(11, 20);
      socket.say({ type: "ready", latestSeq: 20 });
      yield* pass(20);

      yield* play.click(loadOlder);
      yield* outlastRetries;
      yield* play.expect(log).toHaveText(/Older lines could not be loaded\./u);
      yield* node.answer(OUTPUT, output(span(1, 10)));
      yield* play.click(button("Retry"));
      yield* pass(20);
      yield* play.expect(log).toHaveText(/Start of saved output/u);
    }),
  );

  it.effect("stops at what the tab keeps, and lets go of it on the newest line", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      yield* node.answer(OUTPUT, (search) => {
        const before = Number(search.get("before"));
        return output(span(before - Number(search.get("limit")), before - 1));
      });
      socket.print(45_001, 50_000);
      socket.say({ type: "ready", latestSeq: 50_000 });
      yield* pass(20);

      yield* play.click(loadOlder).pipe(Effect.andThen(pass(10)), Effect.repeat({ times: 14 }));
      yield* play.expect(log).toHaveText(/Showing as much as this tab keeps: 20,000 lines/u);

      yield* play.click(button("Jump to latest"));
      yield* pass(10);
      yield* play.expect(loadOlder).toExist();
      yield* play.expect(shown(/Showing as much as this tab keeps/u)).toBeAbsent();
    }),
  );

  it.effect("reads back the lines a replay left out, and resumes before them until it has", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      yield* node.answer(OUTPUT, Effect.succeed(refusal(503, "The node is starting")));
      socket.print(1, 5);
      socket.say({ type: "gap", from: 6, to: 8 });
      socket.print(9, 10);
      socket.say({ type: "ready", latestSeq: 10 });
      yield* outlastRetries;
      yield* play.expect(note).toHaveText("3 lines could not be loaded yet. Retrying…");

      socket.close(1006);
      yield* pass(30, "100 millis");
      const next = yield* latest;
      assert.notStrictEqual(next, socket);
      assert.strictEqual(afterOf(next), "5");

      yield* node.answer(OUTPUT, output([lineOf(8)], true));
      next.say({ type: "gap", from: 6, to: 8 });
      next.print(9, 10);
      next.say({ type: "ready", latestSeq: 10 });
      yield* pass(20);
      yield* play.expect(note).toHaveText("2 lines were pruned before they could be loaded.");
      yield* play.expect(log).toHaveText(/line 8/u);
    }),
  );

  it.effect("fills a gap by itself once the node answers again", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      yield* node.answer(OUTPUT, Effect.succeed(refusal(503, "The node is starting")));
      socket.print(1, 2);
      socket.say({ type: "gap", from: 3, to: 3 });
      socket.print(4, 4);
      socket.say({ type: "ready", latestSeq: 4 });
      yield* outlastRetries;
      yield* play.expect(note).toHaveText("1 line could not be loaded yet. Retrying…");
      yield* node.answer(OUTPUT, output([lineOf(3)]));
      yield* pass(12, "100 millis");
      yield* play.expect(note).toBeAbsent();
      yield* play.expect(log).toHaveText(/line 3/u);
    }),
  );

  it.effect("counts the attempts to reconnect, and stops once the console is back", () =>
    Effect.gen(function* () {
      const { play, socket } = yield* opened;
      socket.print(1, 2);
      socket.say({ type: "ready", latestSeq: 2 });
      yield* pass(20);
      socket.close(1006);
      yield* pass(4);
      yield* play.expect(status("Reconnecting to the console (attempt 1)")).toExist();
      yield* pass(12, "100 millis");
      const second = yield* latest;
      second.close(1006);
      yield* pass(4);
      yield* play.expect(status("Reconnecting to the console (attempt 2)")).toExist();
      yield* play.expect(log).toHaveText(/line 2/u);

      yield* pass(22, "100 millis");
      const third = yield* latest;
      assert.strictEqual(afterOf(third), "2");
      third.say({ type: "ready", latestSeq: 2 });
      yield* pass(20);
      yield* play.expect(status(/Reconnecting/u)).toBeAbsent();
    }),
  );

  it.effect("starts over when the node numbers its lines from the start, even once cleared", () =>
    Effect.gen(function* () {
      const { play, socket } = yield* opened;
      socket.print(901, 902);
      socket.say({ type: "ready", latestSeq: 902 });
      yield* pass(20);
      yield* play.click(button("Log options"));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Clear view" }));
      yield* pass(5);
      yield* play.expect(shown(/line 902/u)).toBeAbsent();

      socket.close(1006);
      yield* pass(12, "100 millis");
      const behind = yield* latest;
      assert.strictEqual(afterOf(behind), "902");
      behind.say({ type: "ready", latestSeq: 3 });
      yield* pass(20);
      const fresh = yield* latest;
      assert.notStrictEqual(fresh, behind);
      assert.isNull(afterOf(fresh));
      fresh.print(1, 3);
      fresh.say({ type: "ready", latestSeq: 3 });
      yield* pass(20);
      yield* play.expect(log).toHaveText(/line 3/u);
      yield* play.expect(shown(/line 901/u)).toBeAbsent();
      yield* play.expect(status(/Reconnecting/u)).toBeAbsent();
    }),
  );

  it.effect("stops reconnecting, clears lines, and rejects history reads on close code 1008", () =>
    Effect.gen(function* () {
      const { play, node, socket } = yield* opened;
      const requests = yield* Ref.make(0);
      yield* node.answer(
        OUTPUT,
        Effect.andThen(
          Ref.update(requests, (count) => count + 1),
          output([]),
        ),
      );
      socket.print(501, 505);
      socket.say({ type: "ready", latestSeq: 505 });
      yield* pass(20);
      yield* play.expect(log).toHaveText(/line 505/u);

      socket.close(1008, "expired");
      yield* pass(20, "100 millis");
      yield* play.expect(status("Session expired. Sign in again.")).toExist();
      yield* play.expect(shown(/Connecting/u)).toBeAbsent();
      yield* play.expect(shown(/line 505/u)).toBeAbsent();
      yield* play.expect(loadOlder).toBeAbsent();
      assert.strictEqual(FakeSocket.opened.length, 1);
      const count = yield* Ref.get(requests);
      assert.strictEqual(count, 0);
    }),
  );

  it.effect("keeps the gap resume cursor across failed and mid-replay disconnects", () =>
    Effect.gen(function* () {
      const { node, socket } = yield* opened;
      yield* node.answer(OUTPUT, Effect.succeed(refusal(503, "The node is starting")));
      socket.print(1, 5);
      socket.say({ type: "gap", from: 6, to: 3005 });
      socket.print(3006, 3006);
      socket.say({ type: "ready", latestSeq: 3006 });
      yield* pass(20);

      socket.close(1006);
      yield* pass(12, "100 millis");
      const failed = yield* latest;
      assert.strictEqual(afterOf(failed), "5");
      failed.close(1006);
      yield* pass(22, "100 millis");
      const partial = yield* latest;
      assert.strictEqual(afterOf(partial), "5");
      partial.print(6, 2053);
      yield* pass(20);
      partial.close(1006);
      yield* pass(42, "100 millis");
      const resumed = yield* latest;
      assert.notStrictEqual(resumed, partial);
      assert.strictEqual(afterOf(resumed), "5");
    }),
  );

  it.effect("cancels evicted gap reads when more than 16 gaps arrive", () =>
    Effect.gen(function* () {
      const { node, socket } = yield* opened;
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      yield* node.answer(
        OUTPUT,
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            const now = yield* Ref.updateAndGet(active, (count) => count + 1);
            yield* Ref.update(peak, (max) => Math.max(max, now));
          }),
          () => Effect.never,
          () => Ref.update(active, (count) => count - 1),
        ),
      );
      socket.say({ type: "ready", latestSeq: 1 });
      for (let index = 0; index < 24; index += 1) {
        const seq = 10 + index * 2;
        socket.say({ type: "gap", from: seq, to: seq });
      }
      yield* pass(20);
      const current = yield* Ref.get(active);
      const highest = yield* Ref.get(peak);
      assert.isAtMost(current, 16);
      assert.isAtMost(highest, 16);
    }),
  );
});
