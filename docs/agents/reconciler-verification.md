# Reconciler verification

Run `bun run test Decisions.formal` for the bounded model check. The normal Vitest suite runs it too. Run `bun run test:deep UnitReconciler` for the separate Effect and SQLite schedules.

`Decisions.formal.test.ts` explores one unit under each restart policy and readiness kind. It starts from every combination of wanted state, hold, stop intent, pending config, dependency wait, zero to two recent crashes, open run status and eight engine observations. A replacement container can have a stop intent while the previous container still has an open run. Each pass calls the real `Decisions.decide`. The test applies its writes, simulates its action and queues every unseen successor. A breadth-first search keeps the shortest trace to each state within its policy and readiness group. A second traversal rejects cycles. Exceeding the pass budget fails the test without discarding any states.

The environment releases holds, grants queued starts, resolves queued dependencies and advances timers. Actions succeed. Engine and probe checks eventually succeed after their deadline. Once a run settles, both a crash and an OOM are explored until the restart limit. Runs stay within one crash window. The proof covers these inputs and transitions. Arbitrary interleavings, engine failures, long healthy runs and persistence need separate tests.
