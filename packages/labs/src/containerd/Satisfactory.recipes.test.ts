import { layer } from "@effect/vitest";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

layer(Lab.platform, { excludeTestServices: true })("Satisfactory recipe", (it) => {
  it.effect("installs from Steam and keeps its volume through a stop and an update", () =>
    Shipped.keepsItsVolume("satisfactory", {
      // Its start.sh refuses to run until 8888 is published.
      ports: [
        { containerPort: 7777, protocol: "udp", hostPort: 31_007 },
        { containerPort: 7777, protocol: "tcp", hostPort: 31_007 },
        { containerPort: 8888, protocol: "tcp", hostPort: 31_008 },
      ],
      capGiB: 12,
      within: "15 minutes",
    }),
  );
});
