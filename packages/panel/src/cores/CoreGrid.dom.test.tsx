import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { PinGrid } from "../units/ChangeDialogs.tsx";
import type { NodeCores, Pinner } from "./coreMap.ts";
import { CoreMap } from "./CoresCard.tsx";

const SELF = "unt_01m83gn9e8ef7bz15dxksj99sv";

const unit = (unitId: string, name: string, running = true): Pinner => ({
  kind: "unit",
  unitId,
  name,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  projectName: "hub",
  running,
  cpuMillis: 1000,
});

const PAPER = unit(SELF, "paper");
const MAP = unit("unt_02m83gn9e8ef7bz15dxksj99sv", "map");

const node = (
  pinned: Record<number, Array<Pinner>>,
  offered: ReadonlyArray<number> = [0, 1, 2, 3],
): NodeCores => ({
  count: offered.length,
  siblings: [
    [0, 2],
    [1, 3],
  ],
  cores: offered.map((core) => {
    const on = pinned[core] ?? [];
    return {
      core,
      pinned: on,
      oversubscribed: on.filter((pinner) => pinner.running).length > 1,
    };
  }),
});

const press = (target: Element | null | undefined) =>
  act(async () => {
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

const mount = async (children: React.ReactNode) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<TooltipProvider>{children}</TooltipProvider>));
  return host;
};

const cell = (host: Element, core: number) =>
  [...host.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.startsWith(`Core ${core}`),
  );

function Pins({ map, seed }: { readonly map: NodeCores; readonly seed: ReadonlyArray<number> }) {
  const [pins, setPins] = useState(seed);
  return <PinGrid map={map} self={SELF} pins={pins} onChange={setPins} />;
}

describe("PinGrid", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("toggles cores and counts them", async () => {
    const host = await mount(<Pins map={node({})} seed={[]} />);
    expect(host.textContent).toContain("Any core");
    await press(cell(host, 2));
    await press(cell(host, 0));
    expect(host.textContent).toContain("2 of 4 cores");
    expect(cell(host, 0)?.getAttribute("aria-pressed")).toBe("true");
    expect(cell(host, 1)?.getAttribute("aria-pressed")).toBe("false");
    await press(cell(host, 2));
    expect(host.textContent).toContain("1 of 4 cores");
  });

  it("groups SMT siblings side by side", async () => {
    const host = await mount(<Pins map={node({})} seed={[]} />);
    const groups = [...host.querySelectorAll('[role="group"] > div > div > div')].map((group) =>
      [...group.querySelectorAll("button")].map((button) => button.textContent),
    );
    expect(groups).toEqual([
      ["0", "2"],
      ["1", "3"],
    ]);
  });

  it("marks cores other servers hold and names them", async () => {
    const map = node({ 1: [PAPER, MAP], 3: [{ kind: "hidden", running: true }] });
    const host = await mount(<Pins map={map} seed={[1]} />);
    expect(cell(host, 1)?.getAttribute("aria-label")).toBe("Core 1, also pinned: map");
    expect(cell(host, 3)?.getAttribute("aria-label")).toBe(
      "Core 3, also pinned: another organisation",
    );
    expect(cell(host, 0)?.getAttribute("aria-label")).toBe("Core 0");
    expect(host.textContent).toContain("Shares cores with hub/map (1).");
  });

  it("offers only the cores the node has when their IDs skip, labelled by ID", async () => {
    const host = await mount(<Pins map={node({ 3: [MAP] }, [0, 1, 3])} seed={[2, 3, 4]} />);
    const groups = [...host.querySelectorAll('[role="group"] > div > div > div')].map((group) =>
      [...group.querySelectorAll("button")].map((button) => button.textContent),
    );
    expect(groups).toEqual([["0"], ["1", "3"]]);
    expect(cell(host, 2)).toBeUndefined();
    expect(host.textContent).toContain("1 of 3 cores");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Cores 2,4 are no longer on this node: saving drops them.",
    );
  });

  it("says saving unpins the server once every pin is gone, and has no pin to clear", async () => {
    const host = await mount(<Pins map={node({}, [0, 1])} seed={[2, 3]} />);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Cores 2-3 are no longer on this node: saving unpins the server.",
    );
    const none = [...host.querySelectorAll("button")].find((b) => b.textContent === "Unpin all");
    expect(none?.hasAttribute("disabled")).toBe(true);
  });

  it("names every core in a tooltip, though above 64 cores most cells drop their number", async () => {
    const wide = Array.from({ length: 72 }, (_, core) => core);
    const host = await mount(<Pins map={node({}, wide)} seed={[]} />);
    expect(cell(host, 70)?.textContent).toBe("");
    expect(cell(host, 70)?.parentElement?.tagName).toBe("SPAN");
    await act(async () => {
      cell(host, 70)?.focus();
    });
    expect(document.body.textContent).toContain("Core 70");
  });

  it("names shared cores as a cpulist", async () => {
    const host = await mount(
      <Pins map={node({ 0: [MAP], 1: [MAP], 3: [MAP] })} seed={[0, 1, 3]} />,
    );
    expect(host.textContent).toContain("Shares cores with hub/map (0-1,3).");
  });

  it("clears every pin with Unpin all", async () => {
    const host = await mount(<Pins map={node({})} seed={[0, 1, 3]} />);
    const none = [...host.querySelectorAll("button")].find((b) => b.textContent === "Unpin all");
    await press(none);
    expect(host.textContent).toContain("Any core");
    expect(none?.hasAttribute("disabled")).toBe(true);
  });
});

describe("CoreMap", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("counts, keys and warns about oversubscribed cores", async () => {
    const map = node({ 0: [PAPER], 1: [PAPER, MAP], 3: [{ kind: "hidden", running: false }] });
    const host = await mount(<CoreMap map={map} />);
    const counts = [...host.querySelectorAll("dd")].map((dd) => dd.textContent);
    expect(counts).toEqual(["3", "1", "1"]);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Core 1");
    expect(host.textContent).toContain("paper");
    expect(host.textContent).toContain("Another organisation");
  });

  it("finds a selected core by its ID when IDs skip", async () => {
    const host = await mount(<CoreMap map={node({ 3: [MAP] }, [0, 1, 3])} />);
    await press(cell(host, 3));
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("map");
  });

  it("outlines the selected core, which a reset outline style would hide", async () => {
    const host = await mount(<CoreMap map={node({ 0: [PAPER] })} />);
    await press(cell(host, 0));
    const chosen = cell(host, 0);
    expect(chosen?.getAttribute("aria-pressed")).toBe("true");
    expect(chosen?.classList.contains("outline-solid")).toBe(true);
    expect(chosen?.classList.contains("outline-none")).toBe(false);
    await press(chosen);
    expect(cell(host, 0)?.classList.contains("outline-solid")).toBe(false);
  });

  it("stays quiet without oversubscription", async () => {
    const host = await mount(<CoreMap map={node({ 0: [PAPER], 2: [MAP] })} />);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await press(cell(host, 2));
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("map");
  });
});
