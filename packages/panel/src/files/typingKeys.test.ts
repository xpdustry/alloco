import { expect, it } from "vitest";

import { typingKeysOf } from "./typingKeys.ts";

it("offers the characters each kind of file is made of", () => {
  const first = (path: string) => typingKeysOf(path).slice(0, 3).join(" ");
  expect(first("/data/config.yml")).toBe(": - #");
  expect(first("/data/server.properties")).toBe("= # :");
  expect(first("/data/ops.json")).toBe("{ } [");
  expect(first("/data/start.sh")).toBe("$ / |");
  expect(first("/data/notes.txt")).toBe(": - #");
  expect(first("/data/plugin.js")).toBe("{ } (");
});
