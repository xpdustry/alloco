import { layer } from "@effect/vitest";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

layer(Lab.platform, { excludeTestServices: true })("Palworld recipe", (it) => {
  it.effect("installs from Steam and keeps its volume through a stop and an update", () =>
    Shipped.keepsItsVolume("palworld", {
      ports: [{ containerPort: 8211, protocol: "udp", hostPort: 31_021 }],
      capGiB: 12,
      within: "15 minutes",
    }),
  );
});
