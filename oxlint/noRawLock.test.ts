import { describe } from "vitest";

import { noRawLock } from "./noRawLock.ts";
import { ruleHarness } from "./ruleHarness.ts";

const SEMAPHORE = 'import * as Semaphore from "effect/Semaphore";\n';
const LOCK_ORDER = 'import * as LockOrder from "#locks/LockOrder.ts";\n';

describe("alloco/no-raw-lock", () => {
  const rule = ruleHarness(noRawLock, { filename: "packages/server/src/domains/DomainService.ts" });

  rule.valid(
    "allows a lease",
    'import * as Lease from "#locks/Lease.ts";\nconst lock = Lease.mutex(LockOrder.Locks.commit);',
  );

  rule.valid(
    "allows a semaphore that bounds concurrency",
    `${SEMAPHORE}const slots = Semaphore.make(PARTS_IN_FLIGHT);`,
  );

  rule.valid(
    "allows reading the lock table",
    `${LOCK_ORDER}const rank = LockOrder.Locks.unit.rank;`,
  );

  rule.invalid("reports a semaphore of one permit", `${SEMAPHORE}const lock = Semaphore.make(1);`);

  rule.invalid(
    "reports one made unsafely under another name",
    'import * as Sem from "effect/Semaphore";\nconst lock = Sem.makeUnsafe(1);',
  );

  rule.invalid("reports a keyed lock", 'import * as KeyedLock from "#locks/KeyedLock.ts";');

  rule.invalid(
    "reports recording a lock as held by hand",
    `${LOCK_ORDER}const held = LockOrder.holding(LockOrder.Locks.unit)(work);`,
  );

  rule.invalid("reports importing it by name", 'import { holding } from "#locks/LockOrder.ts";');

  ruleHarness(noRawLock, { filename: "packages/core/src/locks/Lease.ts" }).valid(
    "allows locks/ to make them",
    `${SEMAPHORE}const semaphore = Semaphore.makeUnsafe(1);`,
  );

  ruleHarness(noRawLock, { filename: "packages/server/src/store/IdCounter.ts" }).invalid(
    "reports an unranked lock in the ID counter",
    `${SEMAPHORE}const lock = Semaphore.make(1);`,
  );
});
