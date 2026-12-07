import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectNetworks from "./ProjectNetworks.ts";

interface Shape {
  readonly make: (project: string, subnet: string) => Effect.Effect<void>;
  /** Marks a container as attached to the bridge so `remove` refuses to delete it. */
  readonly attach: (project: string) => Effect.Effect<void>;
  readonly setOffline: (offline: boolean) => Effect.Effect<void>;
  readonly bridges: Effect.Effect<ReadonlyArray<ProjectNetworks.Bridge>>;
}

export class TestProjectNetworks extends Context.Service<TestProjectNetworks, Shape>()(
  "alloco/catalog/TestProjectNetworks",
) {}

const make = Effect.sync(() => {
  const held = new Map<string, ProjectNetworks.Bridge & { attached: boolean }>();
  const state = { offline: false };
  const control = TestProjectNetworks.of({
    make: (project, subnet) =>
      Effect.sync(() => {
        held.set(`net-${project}`, {
          id: `net-${project}`,
          project,
          subnets: [subnet],
          attached: false,
        });
      }),
    attach: (project) =>
      Effect.sync(() => {
        const found = held.get(`net-${project}`);
        if (found !== undefined) found.attached = true;
      }),
    setOffline: (offline) =>
      Effect.sync(() => {
        state.offline = offline;
      }),
    bridges: Effect.sync(() => [...held.values()]),
  });
  const networks = ProjectNetworks.ProjectNetworks.of({
    list: Effect.sync(() => (state.offline ? Option.none() : Option.some([...held.values()]))),
    remove: (bridge) =>
      Effect.sync(() => {
        const found = held.get(bridge);
        if (state.offline || found?.attached === true) return false;
        held.delete(bridge);
        return true;
      }),
  });
  return Context.make(TestProjectNetworks, control).pipe(
    Context.add(ProjectNetworks.ProjectNetworks, networks),
  );
});

export const layer = Layer.effectContext(make);
