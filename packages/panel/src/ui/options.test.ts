import { expect, it } from "vitest";

import { exactLabel } from "./options.ts";

it("tells options apart that differ only by their spaces", () => {
  const options = ["a", " a", "\u00a0a", "a b", "a  b", "a\u00a0b", " ", ""];
  const labels = options.map(exactLabel);
  expect(new Set(labels).size).toBe(options.length);
  expect(labels[0]).toBe("a");
  expect(labels[3]).toBe("a b");
});
