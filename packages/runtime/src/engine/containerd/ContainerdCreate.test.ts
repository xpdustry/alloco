import { Ownership } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import { Locks } from "@alloco/core/locks/LockOrder.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ContainerId, type RuntimeContainer } from "../EngineTypes.ts";
import * as ContainerdCreate from "./ContainerdCreate.ts";
import { Leases } from "./ContainerdMessages.ts";
import * as TestConnection from "./TestConnection.ts";

const unused = Effect.die("nothing is made for a refused container");

const creating = Effect.fnUntraced(function* (
  changes: Partial<Pick<RuntimeContainer, "name" | "user" | "groupAdd" | "env">>,
) {
  const { connection } = TestConnection.make([
    TestConnection.on(Leases.Create, () => Effect.succeed({})),
    TestConnection.on(Leases.Delete, () => Effect.succeed({})),
  ]);
  const create = ContainerdCreate.make({
    node: { installation: "test", lsm: "none" },
    architecture: "amd64",
    initPath: "/unused",
    connection,
    host: { acquireStoreLock: () => Effect.void },
    creating: yield* Lease.mutex(Locks.containerCreate),
    everyContainer: Effect.succeed([
      {
        id: ContainerId.make("c1"),
        created: {
          name: "taken",
          image: "web",
          stopSignal: "TERM",
          console: false,
          healthcheck: null,
          restart: "never",
          output: "logged",
          network: null,
          ports: [],
          views: [],
          mounts: [],
          hostBase: null,
          projectId: null,
          secrets: [],
        },
      },
    ]),
    images: {
      resolve: () =>
        Effect.succeed({
          name: "web",
          digest: "sha256:0",
          chainId: "sha256:0",
          config: { Cmd: ["run"] },
        }),
    },
    snapshots: {
      prepare: () => unused,
      mounts: () => unused,
      remove: () => unused,
      view: () => unused,
      removeView: () => unused,
    },
    volumes: { locate: () => unused },
    etc: { mountsOf: () => [] },
    logPathOf: (id) => id,
    logTargets: { write: () => unused },
  });
  const { _tag, message } = yield* Effect.flip(
    create({
      name: "free",
      kind: "server",
      image: "web",
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      resources: { cpuMillis: 500, memoryBytes: 64 * 1024 * 1024 },
      network: { mode: "none" },
      ...changes,
    }),
  );
  return `${_tag}: ${message}`;
});

it.effect("refuses a name in use, users it cannot map and variables without a name", () =>
  Effect.gen(function* () {
    const taken = yield* creating({ name: "taken" });
    assert.include(taken, "EngineConflict: create container");
    assert.include(taken, "The name taken is in use by container c1.");
    for (const changes of [
      { user: { uid: Ownership.containerUid(65_536), gid: Ownership.containerGid(1000) } },
      { user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(65_536) } },
      { groupAdd: [65_536] },
    ]) {
      const outside = yield* creating(changes);
      assert.include(outside, "The user or group ID 65536 is out of range.");
    }
    for (const name of ["", "LD_PRELOAD=/x"]) {
      const nameless = yield* creating({ env: { [name]: "x" } });
      assert.include(nameless, "An environment variable has no valid name.");
    }
  }),
);
