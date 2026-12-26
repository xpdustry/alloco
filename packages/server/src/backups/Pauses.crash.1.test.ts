import * as TestBackupCrash from "./TestBackupCrash.ts";

TestBackupCrash.suite("snapshot", { index: 0, of: 2 }, { fate: "stops", servers: 1 });
