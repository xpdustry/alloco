import { Catalog } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Option from "effect/Option";

import * as Calls from "./Calls.ts";
import * as Render from "./Render.ts";

const pinnerOf = (pinner: Catalog.CorePinner) => {
  const name =
    pinner.kind === "unit"
      ? `${pinner.projectName}/${pinner.name}`
      : "pinned by another organisation";
  return pinner.running ? name : `${name} (stopped)`;
};

/** A core's flags: `shared` when more than one server is pinned there, `oversubscribed` when more than one of them runs. */
const flagsOf = (use: Catalog.CoreUse) =>
  Arr.join(
    [
      ...(use.pinned.length > 1 ? ["shared"] : []),
      ...(use.oversubscribed ? ["oversubscribed"] : []),
    ],
    ", ",
  ) || "-";

const siblingsOf = (cores: Catalog.NodeCores, core: number) =>
  Option.match(
    Arr.findFirst(cores.siblings ?? [], (group) => group.includes(core)),
    { onNone: () => "-", onSome: CpuSet.format },
  );

const listed = (cores: ReadonlyArray<number>) => CpuSet.format(cores).replaceAll(",", ", ");

/** Every core with what is pinned to it, or with `all` off only the pinned ones and a line for the free ones. */
const coreRows = (cores: Catalog.NodeCores, all: boolean) => {
  const pinned = Arr.filter(cores.cores, (use) => use.pinned.length > 0);
  const free = Arr.map(
    Arr.filter(cores.cores, (use) => use.pinned.length === 0),
    (use) => use.core,
  );
  const shown = all ? cores.cores : pinned;
  return [
    ...(shown.length === 0
      ? []
      : Render.table(
          ["CORE", "SIBLINGS", "UNITS", "FLAGS"],
          Arr.map(shown, (use) => [
            String(use.core),
            siblingsOf(cores, use.core),
            Arr.join(Arr.map(use.pinned, pinnerOf), ", ") || "-",
            flagsOf(use),
          ]),
        )),
    ...(all || free.length === 0 ? [] : [`${listed(free)} free`]),
    `${cores.count} cores: ${pinned.length} pinned, ${Arr.filter(cores.cores, (use) => use.oversubscribed).length} oversubscribed`,
  ];
};

const nodeCores = Command.make(
  "cores",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("List every core, free ones too, one row each"),
      Flag.withDefault(false),
    ),
  },
  ({ all }) =>
    Calls.read(
      (api) => api.catalog.getNodeCores(),
      Render.answer(Catalog.NodeCores, (cores) => coreRows(cores, all)),
    ),
).pipe(
  Command.withDescription(
    "Show the node's logical cores and the servers pinned to each, with free cores collapsed into ranges (--all lists each); servers you cannot see show as pinned by another organisation (any member)",
  ),
);

export const node = Command.make("node").pipe(
  Command.withDescription("Inspect the node itself"),
  Command.withSubcommands([nodeCores]),
);
