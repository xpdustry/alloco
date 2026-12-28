import { assert, it } from "@effect/vitest";

import { recoveryOf } from "./WorkerRecovery.ts";

// A recorded Start can be unsent, or its reply and even the shim can be lost.
it.each([
  {
    phase: "created",
    startedAt: undefined,
    finishedAt: undefined,
    copy: "launch",
    write: "launch",
  },
  { phase: "running", startedAt: 1, finishedAt: undefined, copy: "follow", write: "follow" },
  { phase: "exited", startedAt: 1, finishedAt: 2, copy: "follow", write: "follow" },
  { phase: "exited", startedAt: 1, finishedAt: undefined, copy: "launch", write: "vanished" },
  { phase: "created", startedAt: 1, finishedAt: undefined, copy: "launch", write: "vanished" },
] as const)(
  "recovers a worker found $phase (started $startedAt, finished $finishedAt)",
  ({ copy, write, ...seen }) => {
    assert.strictEqual(recoveryOf("started", "backup-copy", seen), copy);
    assert.strictEqual(recoveryOf("created", "backup-copy", seen), write);
    for (const kind of ["file-helper", "restore", "restore-shared"] as const) {
      assert.strictEqual(recoveryOf("started", kind, seen), write, kind);
      assert.strictEqual(recoveryOf("created", kind, seen), write, kind);
    }
  },
);
