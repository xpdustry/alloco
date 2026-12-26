import { Errors, Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Renderer } from "effect/ui";
import { Html } from "effect/ui/html";

import { at, bodyOf } from "../account/shared/TestAccount.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelLive, PanelTest } from "../api/TestPanel.ts";
import { CompressFiles } from "./fileCommands.ts";
import { CANCELLED } from "./fileProblem.ts";
import { FilesClient } from "./filesHttpClient.ts";
import { FileTransfers } from "./fileTransfers.ts";
import { HoldFiles, UploadFiles, UploadsLive } from "./fileUploads.ts";

const unitId = Ids.UnitId.make("unt_3rjwbb");
const operationId = Ids.OperationId.make("op_3rjwbb");
const CANCEL = `POST /v1/operations/${operationId}/cancel`;

const operation = (
  state: Runtime.Operation["state"],
  problem: Runtime.Operation["problem"] = null,
) =>
  bodyOf(Runtime.OperationSnapshot, {
    cursor: "boot:1",
    operation: {
      id: operationId,
      kind: "files",
      actor: "system",
      state,
      scope: `unit:${unitId}`,
      error: null,
      problem,
      steps: [],
      outputCursor: null,
      createdAt: at("01"),
      finishedAt: state === "running" ? null : at("01"),
    },
  });

const accepted = { status: 202, body: `{"operationId":"${operationId}"}` };

const pass = (times: number) => TestClock.adjust("50 millis").pipe(Effect.repeat({ times }));

const running = Effect.gen(function* () {
  const node = yield* TestNode;
  const { cancel } = yield* FileTransfers;
  const reads = (reply: Parameters<typeof node.answer>[1]) =>
    node.answer(`GET /v1/operations/${operationId}`, reply);
  yield* reads(operation("running"));
  return { node, reads, cancel: cancel(unitId) };
});

const host = {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }),
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
};

const archive = { unitId, sources: ["/data/a"], archive: "/data/a.zip", replace: false };

layer(
  Layer.mergeAll(CompressFiles.layer, UploadsLive).pipe(
    Layer.provideMerge(FileTransfers.layer),
    Layer.provide(FilesClient.layer),
    Layer.provideMerge(PanelLive),
    Layer.provideMerge(PanelTest),
    Layer.provideMerge(Layer.merge(Layer.succeed(Html.Host, host), Layer.mock(Renderer.Refs, {}))),
  ),
  { buildPerTest: true },
)("cancelling a file transfer", (it) => {
  it.effect("says an upload landed when the node already had every byte", () =>
    Effect.gen(function* () {
      const { node, reads, cancel } = yield* running;
      const upload = (offset: number) =>
        `{"id":"upl_3rjwbb","path":"/data/a.txt","totalBytes":3,"offset":${offset},"chunkBytes":1024,"expiresAt":"2026-01-02T00:00:00Z"}`;
      const listing = `{"path":"/data","entries":[],"truncated":false}`;
      const answers = {
        [`GET /v1/units/${unitId}/files`]: { status: 200, body: listing },
        [`POST /v1/units/${unitId}/uploads`]: { status: 201, body: upload(0) },
        "PUT /v1/uploads/upl_3rjwbb/chunks": { status: 200, body: upload(3) },
        "POST /v1/uploads/upl_3rjwbb/complete": accepted,
      };
      for (const [request, reply] of Object.entries(answers))
        yield* node.answer(request, Effect.succeed(reply));
      const hold = yield* HoldFiles;
      const send = yield* UploadFiles;
      const files = yield* hold({ folder: "/data", files: [new File(["abc"], "a.txt")] });
      const sending = yield* Effect.forkChild(send({ unitId, folder: "/data", files }));
      yield* pass(10);
      yield* cancel;
      yield* pass(10);
      assert.isUndefined(sending.pollUnsafe());
      yield* reads(operation("done"));
      yield* pass(10);
      const late = yield* Fiber.join(sending);
      assert.isTrue(late);
    }),
  );

  it.effect("stops a compression the node had not answered yet", () =>
    Effect.gen(function* () {
      const { node, reads, cancel } = yield* running;
      yield* node.answer(
        `POST /v1/units/${unitId}/files/compress`,
        Effect.as(Effect.sleep("300 millis"), accepted),
      );
      const stopped = operation(
        "failed",
        Errors.Conflict.make({ code: "compression_stopped", detail: "Stopped." }),
      );
      yield* node.answer(CANCEL, () => Effect.andThen(reads(stopped), operation("running")));
      const compress = yield* CompressFiles;
      const packing = yield* Effect.forkChild(Effect.result(compress(archive)));
      yield* pass(2);
      yield* cancel;
      yield* pass(20);
      const asked = yield* node.asked;
      assert.include(asked, CANCEL);
      const ended = yield* Fiber.join(packing);
      assert.strictEqual(Result.isFailure(ended) ? ended.failure.code : null, CANCELLED);
    }),
  );

  it.effect("says an archive was created when it was there before the stop", () =>
    Effect.gen(function* () {
      const { node, reads, cancel } = yield* running;
      yield* node.answer(`POST /v1/units/${unitId}/files/compress`, Effect.succeed(accepted));
      yield* node.answer(CANCEL, Effect.succeed(refusal(409, "Not stoppable")));
      const compress = yield* CompressFiles;
      const packing = yield* Effect.forkChild(compress(archive));
      yield* pass(3);
      yield* cancel;
      yield* reads(operation("done"));
      yield* pass(20);
      const late = yield* Fiber.join(packing);
      assert.isTrue(late);
    }),
  );
});
