import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BoundedBody from "./BoundedBody.ts";

it.effect("reads an answer up to the bound, and stops one that goes past it", () =>
  Effect.gen(function* () {
    const answer = (body: string | ReadableStream<Uint8Array>) =>
      HttpClientResponse.fromWeb(HttpClientRequest.get("http://node.test"), new Response(body));
    const whole = yield* BoundedBody.readText(answer("é€"), 5);
    assert.strictEqual(whole, "é€");
    let sent = 0;
    const long = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += 1;
        controller.enqueue(new Uint8Array(1024));
        if (sent === 100) controller.close();
      },
    });
    const { message } = yield* Effect.flip(BoundedBody.readText(answer(long), 4096));
    assert.strictEqual(message, "the answer is larger than 4096 bytes");
    assert.isBelow(sent, 10, "it stops reading at the bound");
  }),
);
