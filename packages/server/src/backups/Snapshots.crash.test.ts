import * as TestBackupCrash from "./TestBackupCrash.ts";

TestBackupCrash.suite([
  ["snapshot", "dies"],
  ["snapshot", "stops"],
  ["snapshot", "fills"],
]);
