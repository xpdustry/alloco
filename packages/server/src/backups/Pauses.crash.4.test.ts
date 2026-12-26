import * as TestBackupCrash from "./TestBackupCrash.ts";

TestBackupCrash.suite("snapshot", { index: 1, of: 2 }, { fate: "stops", servers: 2 });
