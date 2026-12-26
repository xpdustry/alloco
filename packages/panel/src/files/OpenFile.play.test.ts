import { Files } from "@alloco/contract";
import { layer, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { ALLOWED } from "../account/shared/accessGates.ts";
import { PanelLive, PanelTest, pass, slowly } from "../api/TestPanel.ts";
import { unitWith } from "../api/TestUnits.ts";
import { LocalChoices } from "../browser/localChoices.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ReadFile } from "./filesApi.ts";
import { FilesLive } from "./filesLive.ts";
import { FileTransfers } from "./fileTransfers.ts";
import { OpenFile } from "./OpenFile.ts";

const props = {
  unitId: unitWith().id,
  path: "/data/a.txt",
  pinned: false,
  up: null,
  artwork: null,
  person: null,
  size: 1,
  readable: true,
  managed: false,
  write: ALLOWED,
  restart: ALLOWED,
  manage: null,
};

/** Each read takes a while and answers with what was on disk when it began. */
let onDisk = "opened";
const version = Files.FileVersion.make(`"sha256:${"1".repeat(64)}"`);
const SlowReads = ReadFile.toLayer(
  Effect.succeed(({ path }) =>
    Effect.suspend(() => {
      const content = { kind: "opaque", reason: `The ${onDisk} file.` } as const;
      return Effect.flatMap(slowly("200 millis", { path, version, content }), ({ reply }) => reply);
    }),
  ),
);

const unpinned = Layer.succeed(
  LocalChoices,
  LocalChoices.of({ read: () => "off", write: () => undefined, follow: () => Stream.make("off") }),
);

const Message = UiSchema.TaggedEnum({ Uploaded: {} });

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({}),
  model: Schema.Struct({ round: Schema.Finite }),
  message: Message,
})
  .make({
    init: () => ({ round: 0 }),
    update: { Uploaded: ($) => $.evolve({ round: (round) => round + 1 }) },
    view: (h, { round }) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () =>
          Toaster(h, [
            h.button.on("click", Message.Uploaded()).children("Upload"),
            OpenFile(h, {
              key: "file",
              props: { ...props, uploaded: round === 0 ? null : { round, size: 3 } },
              slots: { back: null },
            }),
          ]),
      }),
  })
  .pipe(
    Component.provide(
      SlowReads.pipe(
        Layer.provideMerge(FilesLive),
        Layer.provideMerge(Layer.merge(FileTransfers.layer, unpinned)),
        Layer.provideMerge(PanelLive),
      ),
    ),
  );

const file = Locator.attr("aria-label", props.path);
const upload = HtmlLocator.role("button", { name: "Upload" });

layer(PanelTest, { buildPerTest: true })("OpenFile", (it) => {
  it.effect("shows the second of two uploads when the first was still being read", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubGlobal("document", new EventTarget())),
        () => Effect.sync(() => vi.unstubAllGlobals()),
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(100);
      yield* play.expect(file).toHaveText(/The opened file/u);
      onDisk = "first";
      yield* play.click(upload);
      yield* pass(10);
      onDisk = "second";
      yield* play.click(upload);
      yield* pass(100);
      yield* play.expect(file).toHaveText(/The second file/u);
    }),
  );
});
