/**
 * A server's address and host ports go to another server only once no container of its own can
 * still hold them: a delete whose container removal fails leaves them where they were, and a port
 * moved off a stopped server never comes back with the container its next start makes.
 */
import { Catalog } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Organisations } from "@alloco/server/access/OrganisationService.ts";
import { ADMIN } from "@alloco/server/access/TestAccess.ts";
import { as, type Sent } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";

import { booted, decodeAccepted, IMAGE, type Node, powered, setUp } from "#TestNode.ts";

const HOST_PORT = 32100;

const web = (name: string) => ({
  name,
  kind: "app",
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ports: [{ containerPort: 8080, protocol: "tcp", hostPort: HOST_PORT }],
  start: true,
});

const created = Effect.fn("AddressRelease.created")(function* (
  node: Node,
  name: string,
  hostPort = HOST_PORT,
) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
    method: "POST",
    cookie: node.cookie,
    json: { ...web(name), ports: [{ containerPort: 8080, protocol: "tcp", hostPort }] },
  });
  return yield* answered(sent);
});

const answered = Effect.fn("AddressRelease.answered")(function* (sent: Sent) {
  assert.isBelow(sent.status, 300, Formatter.format(sent.json));
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) {
    const ended = yield* (yield* OperationRunner).awaitOperation(change.operationId);
    assert.strictEqual(ended.state, "done", ended.error ?? "");
  }
  return change.unit;
});

const deleted = Effect.fn("AddressRelease.deleted")(function* (node: Node, unit: string) {
  const sent = yield* node.send(`/v1/units/${unit}`, { method: "DELETE", cookie: node.cookie });
  assert.strictEqual(sent.status, 202, Formatter.format(sent.json));
  const { operationId } = yield* decodeAccepted(sent.json);
  return yield* (yield* OperationRunner).awaitOperation(operationId);
});

layer(TestStore.platform, { buildPerTest: true })("address release", (it) => {
  it.effect("keeps a server's address and host port until its container is gone", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const organisations = yield* Organisations;
        yield* organisations.addPortRange(node.admin, node.org, {
          fromPort: HOST_PORT,
          toPort: HOST_PORT,
        });
        const engine = yield* FakeEngineControl;
        const old = yield* created(node, "old");

        yield* engine.failNext("remove container", 1, "server");
        const failed = yield* deleted(node, old.id);
        assert.notStrictEqual(failed.state, "done");
        const [container] = yield* (yield* Engine).listContainers({ [Label.unit]: old.id });
        assert.isDefined(container, "the container is still there");
        assert.deepStrictEqual(
          [Label.unit, Label.unitName, Label.projectName, Label.organisationName].map(
            (label) => container?.labels[label],
          ),
          [old.id, "old", node.project.name, ADMIN.organisationName],
          "people read a list by name, beside the ids that identify",
        );
        const blocked = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: web("next"),
        });
        assert.strictEqual(blocked.status, 409, "its host port is still claimed");
        const besideSent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: { ...web("beside"), ports: [] },
        });
        const beside = yield* answered(besideSent);
        assert.notStrictEqual(beside.bridgeIp, old.bridgeIp, "its address is still taken");

        const done = yield* deleted(node, old.id);
        assert.strictEqual(done.state, "done", done.error ?? "");
        const next = yield* created(node, "next");
        assert.strictEqual(next.bridgeIp, old.bridgeIp);
      }),
    ),
  );

  it.effect("never brings a moved host port back with the container a restart makes", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* (yield* Organisations).addPortRange(node.admin, node.org, {
          fromPort: HOST_PORT,
          toPort: HOST_PORT + 1,
        });
        const engine = yield* FakeEngineControl;
        const bindings = Effect.fn("AddressRelease.bindings")(function* (unit: string) {
          const made = yield* engine.created;
          const last = made.findLast((one) => one.resolved.labels[Label.unit] === unit);
          return (last?.resolved.ports ?? []).map((port) => String(port.hostPort));
        });
        const first = yield* created(node, "first");
        const ports = yield* node
          .send(`/v1/units/${first.id}/ports`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.PortList)(sent.json)));
        const [port] = ports.ports;
        if (port === undefined) return yield* Effect.die("the server has no port");
        const move = node.send(`/v1/units/${first.id}/ports/${port.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { hostPort: HOST_PORT + 1 },
        });
        const live = yield* move;
        assert.strictEqual(live.status, 409, "a running container holds it");

        yield* powered(node, first.id, "stop");
        const moved = yield* move;
        assert.strictEqual(moved.status, 200, Formatter.format(moved.json));
        const second = yield* created(node, "second");
        const taken = yield* bindings(second.id);
        assert.include(taken, String(HOST_PORT));

        yield* powered(node, first.id, "start");
        const again = yield* bindings(first.id);
        assert.notInclude(again, String(HOST_PORT), "made anew, not the stopped one started");
        assert.include(again, String(HOST_PORT + 1));
      }),
    ),
  );
});
