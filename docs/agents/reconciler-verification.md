# Reconciler verification

Run `bun run test Decisions.formal` for the bounded model check. The normal Vitest suite runs it too. Run `bun run test:deep UnitReconciler` for the separate Effect and SQLite schedules.

`Decisions.formal.test.ts` explores one unit under each readiness kind. It starts from every combination of wanted state, hold, stop intent, pending config, dependency wait, zero to two recent crashes, open run status, a ready or recovering engine and eight engine observations. A replacement container can have a stop intent while the previous container still has an open run. Each pass calls the real `Decisions.decide`. The test applies its writes, simulates its action and returns every successor to `explore`.

`explore` (`packages/contract/src/TestStateSpace.ts`) is the search. The server and the panel can both import it. It visits every reachable state breadth first, so a failure shows the shortest trace to it. With `acyclic`, a second traversal rejects cycles. A trace longer than `maxDepth` fails the test without discarding any states.

The environment releases holds, grants queued starts, resolves queued dependencies, ends the engine's recovery and advances timers. A start while the engine recovers fails the check. A unit that waits for the recovery does not take a start slot, and its wait counts as neither a crash nor a failed start. Actions succeed. Engine and probe checks eventually succeed after their deadline. Once a run settles, both a crash and an OOM are explored until the restart limit. Runs stay within one crash window. The proof covers these inputs and transitions. The model never loses the engine again once it is ready. Arbitrary interleavings, engine failures, long healthy runs and persistence need separate tests.

## Restore decision

`RestoreDecision.formal.test.ts` explores one server through a restore: every wanted and observed state, keep stopped or not, failures before and after the first write, retries and abandons. It calls the real `RestoreDecision` functions. A server must never run on partly replaced data. An unchanged volume must give each server back as it was. The model assumes that `stop`, `start` and `pause` do what they say. `BackupRestores.test.ts` runs the same endings through the real operation and reconciler.
