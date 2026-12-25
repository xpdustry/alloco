import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Socket } from "effect/socket";
import { vi } from "vitest";

import * as WebSocketConstructor from "./webSocketConstructor.ts";

layer(WebSocketConstructor.layer, { buildPerTest: true })("webSocketConstructor", (it) => {
  it.effect("connects once something listens for the socket to open", () =>
    Effect.gen(function* () {
      const made: Array<EventTarget> = [];
      class FakeSocket extends EventTarget {
        readonly readyState = 1;
        constructor() {
          super();
          made.push(this);
        }
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubGlobal("WebSocket", FakeSocket)),
        () => Effect.sync(() => vi.unstubAllGlobals()),
      );
      const construct = yield* Socket.WebSocketConstructor;
      const socket = construct("ws://node.test/console");
      const heard: Array<string> = [];
      socket.addEventListener("message", () => heard.push("message"));
      assert.deepStrictEqual([made.length, socket.readyState], [0, 0]);
      socket.addEventListener("open", () => heard.push("open"));
      assert.deepStrictEqual([made.length, socket.readyState], [1, 1]);
      made[0]?.dispatchEvent(new Event("open"));
      made[0]?.dispatchEvent(new Event("message"));
      assert.deepStrictEqual(heard, ["open", "message"]);
    }),
  );
});
