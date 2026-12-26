import * as TestBackupCrash from "./TestBackupCrash.ts";

TestBackupCrash.suite(
  "snapshot",
  { index: 0, of: 3 },
  { fate: "fills", servers: 2, copyHangs: true },
);
