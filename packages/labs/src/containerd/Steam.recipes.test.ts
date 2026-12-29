import type { Catalog } from "@alloco/contract";
import { layer } from "@effect/vitest";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

interface Game {
  readonly slug: string;
  readonly ports: ReadonlyArray<Catalog.PortCreate>;
}

const GAMES: ReadonlyArray<Game> = [
  { slug: "palworld", ports: [{ containerPort: 8211, protocol: "udp", hostPort: 31_021 }] },
  {
    // Its start.sh refuses to run until 8888 is published.
    slug: "satisfactory",
    ports: [
      { containerPort: 7777, protocol: "udp", hostPort: 31_007 },
      { containerPort: 7777, protocol: "tcp", hostPort: 31_007 },
      { containerPort: 8888, protocol: "tcp", hostPort: 31_008 },
    ],
  },
];

layer(Lab.platform, { excludeTestServices: true })("Steam recipes", (it) => {
  it.effect.each(GAMES)(
    "$slug installs from Steam and keeps its volume through a stop and an update",
    ({ slug, ports }) => Shipped.keepsItsVolume(slug, { ports, capGiB: 12, within: "15 minutes" }),
  );
});
