/**
 * A redeploy asks the registry for the unit's image tag again: a digest that moved is saved and a
 * running unit restarts on it; one that did not restarts nothing unless forced.
 */
import { Catalog, History, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { booted, created, done, type Node, setUp, unitOf } from "#TestNode.ts";

const TAG = "registry.example/app:latest";
const OTHER = "registry.example/other:1";

const app = {
  name: "web",
  kind: "app",
  process: { image: TAG, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  start: true,
};

const pinnedTo = (unit: Catalog.Unit) => unit.config?.process?.imageDigest;

/** The images server containers were made from, oldest first. */
const serversMade = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  return Arr.map(
    Arr.filter(made, (each) => each.resolved.labels["alloco.kind"] === "server"),
    (each) => each.resolved.image,
  );
});

/** How many times the registry was asked about `TAG`. */
const resolves = Effect.map(
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) => control.registryAuths),
  (calls) => calls.filter((call) => call.operation === "resolve image" && call.ref === TAG).length,
);

/** The unit's `unit.redeploy` History rows, newest first. */
const redeploysFiled = Effect.fn("redeploysFiled")(function* (node: Node, unit: Catalog.Unit) {
  const sent = yield* node.send(`/v1/history?scope=unit:${unit.id}`, { cookie: node.cookie });
  const page = yield* as(History.HistoryPage)(sent.json);
  return page.entries.filter((entry) => entry.verb === "unit.redeploy");
});

const redeploy = Effect.fn("redeploy")(function* (node: Node, unit: Catalog.Unit, json = {}) {
  const sent = yield* node.send(`/v1/units/${unit.id}/actions/redeploy`, {
    method: "POST",
    cookie: node.cookie,
    json,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
  const result = yield* as(Runtime.RedeployResult)(sent.json);
  if (result.operationId !== null) {
    yield* done(result.operationId);
    yield* TestLifecycle.started(unit.id);
  }
  return result;
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Redeploy", (it) => {
  it.effect("restarts nothing while the registry still names the digest the unit runs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const unit = yield* created(node, app);
        const before = yield* serversMade;

        const result = yield* redeploy(node, unit);
        assert.deepInclude(result, { changed: false, operationId: null });
        assert.strictEqual(result.imageDigest, pinnedTo(unit));
        const unchanged = yield* serversMade;
        assert.deepStrictEqual(unchanged, before);
        const checked = yield* redeploysFiled(node, unit);
        assert.lengthOf(checked, 0, "a check that changes nothing files nothing");

        const forced = yield* redeploy(node, unit, { force: true });
        assert.isFalse(forced.changed);
        assert.isNotNull(forced.operationId);
        const restarted = yield* unitOf(node, unit.id);
        assert.notStrictEqual(restarted.runtime.runId, unit.runtime.runId);
        assert.strictEqual(pinnedTo(restarted), pinnedTo(unit));
        const [filed] = yield* redeploysFiled(node, unit);
        assert.strictEqual(filed?.operationId, forced.operationId);
        assert.match(filed?.actor ?? "", /^person:/u);
        assert.deepStrictEqual(filed?.detail, {
          image: TAG,
          from: pinnedTo(unit) ?? null,
          to: forced.imageDigest,
          changed: false,
        });
      }),
    ),
  );

  it.effect("restarts the unit on the digest its tag names now", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const unit = yield* created(node, app);
        const digest = yield* control.publish(TAG);
        const fresh = `registry.example/app@${digest}`;

        const result = yield* redeploy(node, unit);
        assert.deepInclude(result, { changed: true, imageDigest: fresh });
        const moved = yield* unitOf(node, unit.id);
        assert.strictEqual(pinnedTo(moved), fresh);
        assert.strictEqual(moved.observedState, "running");
        const made = yield* serversMade;
        assert.strictEqual(made.at(-1), fresh);
        const [filed] = yield* redeploysFiled(node, unit);
        assert.deepInclude(filed?.detail, {
          from: pinnedTo(unit) ?? null,
          to: fresh,
          changed: true,
        });
      }),
    ),
  );

  it.effect("deploys the digest it reported, though the tag moves again before the restart", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const unit = yield* created(node, app);
        const first = yield* control.publish(TAG);
        yield* control.publishAfterNextResolve(TAG);
        const lookupsBefore = yield* resolves;

        const result = yield* redeploy(node, unit);
        const reported = `registry.example/app@${first}`;
        assert.deepInclude(result, { changed: true, imageDigest: reported });
        const moved = yield* unitOf(node, unit.id);
        assert.strictEqual(pinnedTo(moved), reported);
        const made = yield* serversMade;
        assert.strictEqual(made.at(-1), reported);
        // The operation asked no registry again, so an outage after the answer could not fail it.
        const lookupsAfter = yield* resolves;
        assert.strictEqual(lookupsAfter - lookupsBefore, 1);
      }),
    ),
  );

  it.effect.each([
    { case: "the registry moved the tag", publish: true },
    { case: "the registry kept the tag", publish: false },
  ])(
    "refuses as stale_revision when the image changed since the redeploy resolved ($case)",
    ({ publish }) =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(TAG);
          yield* control.addImage(OTHER);
          const unit = yield* created(node, app);
          if (publish) yield* control.publish(TAG);
          const lookup = yield* control.pauseNext("resolve image");
          const asked = yield* node
            .send(`/v1/units/${unit.id}/actions/redeploy`, {
              method: "POST",
              cookie: node.cookie,
              json: {},
            })
            .pipe(Effect.forkChild);

          // The unit's image changes while the registry is asked about the old one.
          yield* Deferred.await(lookup.reached);
          const { revision } = yield* unitOf(node, unit.id);
          const edit = yield* node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision, process: { ...app.process, image: OTHER } },
          });
          const change = yield* as(Catalog.UnitChange)(edit.json);
          const editing = yield* Effect.fromNullishOr(change.operationId);
          yield* done(editing);
          yield* Deferred.succeed(lookup.release, undefined);

          const sent = yield* Fiber.join(asked);
          const body = yield* jsonText(sent.json);
          assert.strictEqual(sent.status, 409, body);
          const problem = yield* as(Schema.Struct({ code: Schema.String }))(sent.json);
          assert.strictEqual(problem.code, "stale_revision");
        }),
      ),
  );

  it.effect.each([
    { case: "unforced", force: false },
    { case: "forced", force: true },
  ])(
    "files the transition from the digest held at commit, after a racing redeploy ($case)",
    ({ force }) =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(TAG);
          const unit = yield* created(node, app);
          const digest = yield* control.publish(TAG);
          const fresh = `registry.example/app@${digest}`;
          const lookup = yield* control.pauseNext("resolve image");
          const late = yield* redeploy(node, unit, { force }).pipe(Effect.forkChild);

          // Another redeploy saves the new digest while the first one waits on the registry.
          yield* Deferred.await(lookup.reached);
          const first = yield* redeploy(node, unit);
          assert.deepInclude(first, { changed: true, imageDigest: fresh });
          yield* Deferred.succeed(lookup.release, undefined);

          const second = yield* Fiber.join(late);
          assert.deepInclude(second, { changed: false, imageDigest: fresh });
          const filed = yield* redeploysFiled(node, unit);
          if (force) {
            assert.isNotNull(second.operationId);
            assert.lengthOf(filed, 2);
            assert.deepStrictEqual(filed[0]?.detail, {
              image: TAG,
              from: fresh,
              to: fresh,
              changed: false,
            });
          } else {
            assert.isNull(second.operationId);
            assert.lengthOf(filed, 1, "a redeploy another one already did files nothing");
          }
          assert.deepInclude(filed.at(-1)?.detail, {
            from: pinnedTo(unit) ?? null,
            to: fresh,
            changed: true,
          });
        }),
      ),
  );

  it.effect("refuses as image_unresolved when the registry cannot say, changing nothing", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const unit = yield* created(node, app);
        yield* control.failNext("resolve image", 1, "server");
        const before = yield* serversMade;

        const sent = yield* node.send(`/v1/units/${unit.id}/actions/redeploy`, {
          method: "POST",
          cookie: node.cookie,
          json: {},
        });
        assert.strictEqual(sent.status, 409);
        const problem = yield* as(Schema.Struct({ code: Schema.String }))(sent.json);
        assert.strictEqual(problem.code, "image_unresolved");
        const after = yield* serversMade;
        assert.deepStrictEqual(after, before);
        const kept = yield* unitOf(node, unit.id);
        assert.strictEqual(pinnedTo(kept), pinnedTo(unit));
      }),
    ),
  );
});
