import { describe, expect, it } from "vitest";

import { nextSort, sortedBy } from "./tableSort.ts";

describe("table sorting", () => {
  it("cycles a header through ascending, descending and unsorted", () => {
    const ascending = nextSort(null, "Port");
    const descending = nextSort(ascending, "Port");
    expect(ascending).toEqual({ by: "Port", descending: false });
    expect(descending).toEqual({ by: "Port", descending: true });
    expect(nextSort(descending, "Port")).toBeNull();
    expect(nextSort(descending, "Public")).toEqual({ by: "Public", descending: false });
  });

  it("orders numbers by size and text the way people read it", () => {
    expect(sortedBy([25_565, 80, 8080], (port) => port, false)).toEqual([80, 8080, 25_565]);
    expect(sortedBy([25_565, 80, 8080], (port) => port, true)).toEqual([25_565, 8080, 80]);
    expect(sortedBy(["web-10", "Web-2", "api"], (name) => name, false)).toEqual([
      "api",
      "Web-2",
      "web-10",
    ]);
  });

  it("keeps rows without a value last, and ties in the order they came", () => {
    const rows = [
      { name: "a", port: null },
      { name: "b", port: 2 },
      { name: "c", port: 1 },
      { name: "d", port: 2 },
    ];
    const names = (descending: boolean) =>
      sortedBy(rows, (row) => row.port, descending).map((row) => row.name);
    expect(names(false)).toEqual(["c", "b", "d", "a"]);
    expect(names(true)).toEqual(["b", "d", "c", "a"]);
  });
});
