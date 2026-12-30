/**
 * A deploy interrupted by the node's death after each of its operation's commits. Once the node is
 * back, the server is on the new image or exactly as it was, and nothing is left locked.
 */
import { Ids, Sources } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as FakeHelpers from "@alloco/server/units/FakeHelpers.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  booted,
  created,
  decodeAccepted,
  done,
  edited,
  onNode,
  status,
  mortal,
} from "#TestNode.ts";

const SOURCE = { repository: "https://github.com/acme/app", ref: "main" };
const OTHER = "registry.example/web:1";
const MAX_CUT = 60;
/** The one place a restart loses the build: the image crosses a pipe once. */
const LOST = "Alloco restarted while it received the built image";

const DEPLOYS = [
  { name: "a build", request: {}, breaks: false },
  { name: "a build that fails", request: {}, breaks: true },
  { name: "an undo", request: { undo: true }, breaks: false },
  { name: "another image", request: { source: { kind: "image", image: OTHER } }, breaks: false },
] as const;

const stateOf = Effect.fn("stateOf")(function* (unit: string) {
  const places =
    yield* TestAccess.select`SELECT place, image_ref FROM unit_source WHERE unit_id = ${unit} ORDER BY place`;
  const saved = yield* TestAccess.select`
    SELECT s.image_ref, u.revision FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unit}
  `;
  return { places, saved };
});

layer(TestStore.platform, { buildPerTest: true })("deploys across a crash", (it) => {
  it.effect.each(DEPLOYS)("$name lands once or not at all, whatever commit it dies after", (of) =>
    Effect.gen(function* () {
      const isImage = "source" in of.request;
      let crashed = 0;
      let lost = 0;
      let reachedEnd = false;
      for (let cut = 2; cut <= MAX_CUT && !reachedEnd; cut += 1) {
        let builds = 0;
        const {
          arm,
          diedDuring,
          first: dying,
          kept,
          resumed,
        } = yield* mortal(cut, (body) => {
          if (FakeBuildKit.isBuildKit(body)) builds += 1;
          return of.breaks && builds > 2 && FakeBuildKit.isBuildKit(body)
            ? { exitCode: 1, logs: "ERROR: exit code 2" }
            : Option.getOrElse(FakeHelpers.succeeded(body), () => ({ exitCode: 0, logs: "" }));
        });
        const first = yield* onNode(function* (node) {
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(OTHER);
          yield* control.addImage("registry.example/web:0");
          const build = Effect.gen(function* () {
            const sent = yield* node.send.post(
              `/api/projects/${node.project.id}/builds`,
              node.cookie,
              SOURCE,
            );
            const { operationId } = yield* decodeAccepted(sent.json);
            yield* done(operationId);
            const [row] =
              yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operationId}`;
            return Ids.BuildId.make(String(row?.[0]));
          });
          const one = yield* build;
          const two = yield* build;
          const unit = yield* created(node, {
            name: "web",
            kind: "app",
            process: isImage ? { image: "registry.example/web:0" } : { buildId: one },
            start: true,
          });
          if (!isImage) yield* edited(node, unit.id, { process: { buildId: two } });
          const before = yield* stateOf(unit.id);
          yield* arm;
          const sent = yield* node.send.post(
            `/api/units/${unit.id}/actions/deploy`,
            node.cookie,
            of.request,
          );
          yield* status(sent, 200);
          const { operationId, buildId } = yield* as(Sources.DeployResult)(sent.json);
          if (operationId === null) return yield* Effect.die("a deploy runs an operation");
          const died = yield* diedDuring(operationId);
          const image = isImage ? OTHER : `alloco.local/build:${buildId ?? one}`;
          return { died, operationId, unit: unit.id, before, image };
        }, dying);
        yield* booted(
          Effect.gen(function* () {
            const ended = yield* resumed(first.operationId);
            const label = `cut ${cut}: ${ended.state} ${ended.error ?? ""}`;
            const after = yield* stateOf(first.unit);
            const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
            assert.deepStrictEqual(locks, [], label);
            const isLost = ended.error?.includes(LOST) === true;
            if (isLost) lost += 1;
            assert.strictEqual(ended.state, of.breaks || isLost ? "failed" : "done", label);
            if (ended.state === "failed") return assert.deepStrictEqual(after, first.before, label);
            const revision = Number(first.before.saved[0]?.[1]) + 1;
            assert.deepStrictEqual(after.saved, [[first.image, revision]], label);
            const previous = "undo" in of.request ? [] : [["previous", first.before.saved[0]?.[0]]];
            assert.deepStrictEqual(after.places, [["current", first.image], ...previous], label);
          }),
          kept,
        );
        if (first.died) crashed += 1;
        else reachedEnd = true;
      }
      assert.isAbove(crashed, 1, "never hit a crash cut");
      assert.isTrue(reachedEnd, `still crashed at cut ${MAX_CUT}: raise MAX_CUT`);
      assert.isAtMost(lost, 1, "more than one cut lost the build");
    }),
  );
});
