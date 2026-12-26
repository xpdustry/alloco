import { Ids } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import type { Place } from "./Navigation.ts";
import { paths } from "./routes.ts";
import { isHeld, moveBetween } from "./screenMove.ts";

const project = paths.project(Ids.ProjectId.make("prj_3rjwbb"));
const files = paths.server(Ids.UnitId.make("unt_3rjwbb"), "files");
const recipe = paths.recipe(Ids.RecipeId.make("rcp_3rjwbb"));

const at = (idx: number, path: string, search = ""): Place => ({
  path,
  search,
  idx,
  entry: `${idx}`,
  kind: "push",
  animated: false,
  deserted: false,
});

describe("how a screen comes in", () => {
  it("goes forward to what lies deeper, back to where it came from, and across to a neighbour", () => {
    expect(moveBetween(at(0, paths.fleet), at(1, project))).toBe("forward");
    expect(moveBetween(at(1, project), at(0, paths.fleet))).toBe("back");
    expect(moveBetween(at(1, project), at(1, `${project}/access`))).toBe("across");
    expect(moveBetween(at(1, project), at(2, paths.recipes))).toBe("across");
    expect(moveBetween(at(1, project), at(0, paths.recipes))).toBe("back");
    expect(moveBetween(at(1, paths.recipes), at(1, recipe))).toBe("forward");
  });

  it("follows folders under one path", () => {
    const top = at(1, files);
    const world = at(2, files, "?path=/data/world");
    expect(isHeld(top, world, "phone")).toBe(true);
    expect(isHeld(top, world, "desktop")).toBe(false);
    expect(moveBetween(top, world)).toBe("forward");
    expect(moveBetween(world, top)).toBe("back");
    expect(moveBetween(top, at(2, files, "?file=/data/world/level.dat"))).toBe("forward");
    expect(moveBetween(top, at(2, files, "?path=/data"))).toBe("across");
    expect(moveBetween(world, at(2, files, "?path=/data/plugins"))).toBe("across");
  });

  it("tells a recipe's sections apart, but not a choice within one", () => {
    expect(isHeld(at(1, recipe), at(1, recipe, "?tab=revisions"), "phone")).toBe(true);
    expect(isHeld(at(1, recipe), at(1, recipe, "?tab=revisions"), "desktop")).toBe(true);
    expect(isHeld(at(1, files), at(1, files, "?run=run_3rjwbb"), "phone")).toBe(false);
  });

  it("stays when the same place gets its short path", () => {
    const long = `/o/org_3rjwbb${project}/access`;
    expect(isHeld(at(1, long), at(1, `${project}/access`), "desktop")).toBe(false);
    expect(isHeld(at(1, long), at(1, project), "desktop")).toBe(true);
  });
});
