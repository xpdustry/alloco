import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CpuSet } from "@alloco/contract/pure";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { checkPins, missingPins, siblingsOf, sysfsCores, usableOf } from "./NodeCores.ts";

const list = (text: string) => {
  const parsed = CpuSet.parseList(text);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.cores;
};

/** A fake `/` holding the given files, removed after `use`. */
const withTree = <A, E>(
  files: Readonly<Record<string, string>>,
  use: (root: string) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-cores-"));
      for (const [path, text] of Object.entries(files)) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, path), text);
      }
      return root;
    }),
    use,
    (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

describe("the node's usable cores", () => {
  it.effect("reads the root cpuset, not the narrower one alloco itself runs under", () =>
    withTree(
      {
        "sys/devices/system/cpu/online": "0-7\n",
        "sys/fs/cgroup/cpuset.cpus.effective": "0-5\n",
        "proc/self/cgroup": "0::/system.slice/alloco.service\n",
        "sys/fs/cgroup/system.slice/alloco.service/cpuset.cpus.effective": "0\n",
      },
      (root) =>
        Effect.gen(function* () {
          const usable = yield* sysfsCores(root).usable;
          assert.deepStrictEqual(usable, { cores: [0, 1, 2, 3, 4, 5], fresh: true });
        }),
    ),
  );

  it.effect("reads SMT siblings for the core map only", () =>
    withTree(
      {
        "sys/devices/system/cpu/online": "0-3\n",
        "sys/devices/system/cpu/cpu0/topology/thread_siblings_list": "0,2\n",
        "sys/devices/system/cpu/cpu1/topology/thread_siblings_list": "1,3\n",
      },
      (root) =>
        Effect.gen(function* () {
          const cores = sysfsCores(root);
          const usable = (yield* cores.usable).cores;
          assert.deepStrictEqual(usable, [0, 1, 2, 3]);
          NodeFS.rmSync(NodePath.join(root, "sys/devices/system/cpu/cpu0"), { recursive: true });
          const topology = yield* cores.topology;
          assert.deepStrictEqual(topology, {
            usable: [0, 1, 2, 3],
            siblings: [[0], [1, 3], [2]],
          });
        }),
    ),
  );

  it.effect("keeps the last cores it read when sysfs fails, and never guesses them", () =>
    withTree({}, (root) =>
      Effect.gen(function* () {
        const cores = sysfsCores(root);
        const online = NodePath.join(root, "sys/devices/system/cpu/online");
        const unread = yield* cores.usable;
        assert.deepStrictEqual(unread, { cores: [], fresh: false });
        NodeFS.mkdirSync(NodePath.dirname(online), { recursive: true });
        NodeFS.writeFileSync(online, "0-1,3\n");
        const read = yield* cores.usable;
        assert.deepStrictEqual(read, { cores: [0, 1, 3], fresh: true });
        NodeFS.rmSync(online);
        const kept = yield* cores.usable;
        assert.deepStrictEqual(kept, { cores: [0, 1, 3], fresh: false });
        const topology = yield* cores.topology;
        assert.deepStrictEqual(topology.usable, [0, 1, 3]);
      }),
    ),
  );

  it("reads an online list whose IDs skip", () => {
    assert.deepStrictEqual(list("0-1,3"), [0, 1, 3]);
    assert.deepStrictEqual(list("0-3,8-11"), [0, 1, 2, 3, 8, 9, 10, 11]);
  });

  it("keeps the online cores within the node's cpuset, or every online core without one", () => {
    assert.deepStrictEqual(usableOf(list("0-1,3"), list("0-7")), [0, 1, 3]);
    assert.deepStrictEqual(usableOf(list("0-7"), list("2-3,6")), [2, 3, 6]);
    assert.deepStrictEqual(usableOf(list("0-1,3"), undefined), [0, 1, 3]);
    assert.deepStrictEqual(usableOf(list("0-1"), list("4-5")), [0, 1], "never no core at all");
  });

  it("groups SMT siblings among usable cores, and lets a core sysfs omits stand alone", () => {
    const listed = (core: number) => (core === 3 ? undefined : [core % 2, (core % 2) + 2]);
    assert.deepStrictEqual(siblingsOf([0, 1, 2, 3], listed), [
      [0, 2],
      [1, 3],
    ]);
    assert.deepStrictEqual(siblingsOf([0, 1, 3], listed), [[0], [1, 3]]);
    assert.deepStrictEqual(siblingsOf([0, 1, 2], listed), [[0, 2], [1]]);
    assert.isUndefined(siblingsOf([0, 1], () => undefined));
  });

  it.effect("validates pins against the usable set, not a count", () =>
    Effect.gen(function* () {
      const cores = { usable: [0, 1, 3] };
      assert.deepStrictEqual(missingPins([1, 2, 3], cores), [2]);
      yield* checkPins([0, 3], 2000, cores);
      const refused = yield* Effect.flip(checkPins([2], 1000, cores));
      assert.strictEqual(refused.code, "cpu_pin_out_of_range");
      assert.deepStrictEqual(refused.cores, {
        count: 3,
        usable: "0-1,3",
        outOfRange: [2],
        pinned: 1,
        cpuMillis: 1000,
      });
      assert.include(refused.detail, "offers cores 0-1,3; it has no core 2");
    }),
  );

  it.effect("weighs a limit against pins the node lost, without refusing them", () =>
    Effect.gen(function* () {
      const cores = { usable: [0, 1] };
      yield* checkPins([2], 1000, cores, false);
      const refused = yield* Effect.flip(checkPins([2], 1500, cores, false));
      assert.strictEqual(refused.code, "cpu_limit_exceeds_pins");
      assert.strictEqual(refused.cores?.count, 2, "the real count, not a sentinel");
    }),
  );
});
