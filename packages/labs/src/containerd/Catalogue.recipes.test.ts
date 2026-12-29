import { layer } from "@effect/vitest";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

layer(Lab.platform, { excludeTestServices: true, concurrent: true })("Catalogue recipes", (it) => {
  it.effect.each([
    "postgresql",
    "mariadb",
    "valkey",
    "caddy",
    "uptime-kuma",
    "grafana",
    "loki",
    "rustfs",
    "velocity",
  ])("%s starts from its recipe and keeps its volume through a stop and an update", (slug) =>
    Shipped.keepsItsVolume(slug),
  );
});
