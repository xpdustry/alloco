import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { press, rooted, setMobile, typed, unmountRoots } from "../test/dom.ts";
import { projectRow, testUnit } from "../test/fixtures.ts";
import { ServerTree } from "./ServerTree.tsx";
import { pickGroups } from "./startOrder.ts";

const servers = (project: string, count: number) =>
  Array.from({ length: count }, (_, index) =>
    testUnit({ id: `${project}-${index + 1}`, name: `${project}-${index + 1}` }),
  );

const groups = pickGroups({
  rows: [projectRow("games", servers("games", 6)), projectRow("data", servers("data", 3))],
  shared: [],
});

/** Its hidden input: happy-dom also sends a click on the box itself through the label again. */
const tick = (box: Element | null | undefined) =>
  press(box?.parentElement?.querySelector("input[type=checkbox]"));

const mount = async (start: ReadonlyArray<string>, shown = groups) => {
  function Harness() {
    const [selected, setSelected] = useState(start);
    return (
      <ServerTree label="Wait for" groups={shown} selected={selected} onChange={setSelected} />
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={createQueryClient()}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
  const fold = (project: string) =>
    [...host.querySelectorAll("button[aria-expanded]")].find((each) =>
      each.textContent?.startsWith(project),
    );
  const boxOf = (label: string) =>
    [...host.querySelectorAll("label")]
      .find((each) => each.textContent === label)
      ?.querySelector('[role="checkbox"]');
  const search = host.querySelector("input:not([type=checkbox])");
  if (!(search instanceof HTMLInputElement)) throw new Error("no search");
  return {
    host,
    search,
    fold,
    open: (project: string) => fold(project)?.getAttribute("aria-expanded"),
    box: boxOf,
    all: (project: string) => boxOf(`All servers in ${project}`),
  };
};

describe("ServerTree", () => {
  beforeEach(() => setMobile(false));
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("opens the projects with something picked, or all of them when there are few", async () => {
    const tree = await mount(["data-1"]);
    expect([tree.open("games"), tree.open("data")]).toEqual(["false", "true"]);
    // Unpicking the last one does not fold it under the pointer.
    await tick(tree.box("data-1"));
    expect(tree.host.textContent).toContain("0 selected");
    expect(tree.open("data")).toBe("true");
    const few = await mount([], groups.slice(1));
    expect(few.open("data")).toBe("true");
  });

  it("shows a project partly picked as mixed, then picks and clears all of it", async () => {
    const tree = await mount(["data-1"]);
    expect(tree.all("data")?.getAttribute("aria-checked")).toBe("mixed");
    expect(tree.fold("data")?.textContent).toContain("1 of 3");
    await tick(tree.all("data"));
    expect(tree.all("data")?.getAttribute("aria-checked")).toBe("true");
    expect(tree.host.textContent).toContain("3 selected");
    await tick(tree.all("data"));
    expect(tree.all("data")?.getAttribute("aria-checked")).toBe("false");
    expect(tree.host.textContent).toContain("0 selected");
  });

  it("opens what a search finds, and clearing it folds them as they were", async () => {
    const tree = await mount(["data-1"]);
    await typed(tree.search, "games-2");
    expect(tree.open("games")).toBe("true");
    expect(tree.box("games-2")).toBeDefined();
    expect(tree.box("games-3")).toBeUndefined();
    expect(tree.fold("data")).toBeUndefined();
    await press(tree.fold("games"));
    expect(tree.open("games")).toBe("false");
    await typed(tree.search, "");
    expect([tree.open("games"), tree.open("data")]).toEqual(["false", "true"]);
  });
});
